use axum::{
    extract::{Multipart, Path, Query, State},
    http::{header, HeaderMap, StatusCode},
    response::IntoResponse,
    routing::{get, post},
    Json, Router,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::path::PathBuf;
use uuid::Uuid;

use crate::{auth::AuthUser, state::AppState};

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/list", get(list_media))
        .route("/upload", post(upload_media))
        .route("/:id", get(get_media).delete(delete_media))
}

#[derive(Deserialize)]
struct MediaListQuery {
    #[serde(rename = "deviceId")]
    device_id: Option<String>,
    #[serde(rename = "type")]
    media_type: Option<String>,
    limit: Option<i64>,
}

async fn list_media(
    State(state): State<AppState>,
    auth: AuthUser,
    Query(q): Query<MediaListQuery>,
) -> impl IntoResponse {
    let see_all = auth.role == "admin" && auth.admin_unlocked;
    let limit = q.limit.unwrap_or(100).clamp(1, 500);
    let device_filter = q.device_id.as_deref().filter(|s| !s.trim().is_empty());
    let type_filter = q.media_type.as_deref().filter(|s| !s.trim().is_empty());

    let rows = sqlx::query_as::<_, (Uuid, String, String, String, String, String, i64, chrono::DateTime<chrono::Utc>)>(
        "SELECT id, device_id, media_type, source, filename, mime_type, size_bytes, created_at
         FROM media_assets
         WHERE ($1 OR user_id = $2)
           AND ($3::text IS NULL OR device_id = $3)
           AND ($4::text IS NULL OR media_type = $4)
         ORDER BY created_at DESC
         LIMIT $5",
    )
    .bind(see_all)
    .bind(auth.id)
    .bind(device_filter)
    .bind(type_filter)
    .bind(limit)
    .fetch_all(&state.db)
    .await;

    match rows {
        Ok(list) => {
            let items: Vec<Value> = list
                .into_iter()
                .map(|(id, device_id, media_type, source, filename, mime_type, size_bytes, created_at)| {
                    json!({
                        "id": id,
                        "deviceId": device_id,
                        "type": media_type,
                        "mediaType": media_type,
                        "source": source,
                        "filename": filename,
                        "mimeType": mime_type,
                        "size": size_bytes,
                        "url": format!("/api/media/{}", id),
                        "createdAt": created_at.to_rfc3339(),
                    })
                })
                .collect();
            (StatusCode::OK, Json(json!({ "success": true, "items": items })))
        }
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "success": false, "items": [], "error": e.to_string() })),
        ),
    }
}

async fn upload_media(
    State(state): State<AppState>,
    auth: AuthUser,
    mut multipart: Multipart,
) -> impl IntoResponse {
    let mut device_id = String::new();
    let mut media_type = "image".to_string();
    let mut source = "camera".to_string();
    let mut file_bytes: Option<Vec<u8>> = None;
    let mut filename = format!("media_{}.bin", Uuid::new_v4());
    let mut mime_type = "application/octet-stream".to_string();

    while let Ok(Some(field)) = multipart.next_field().await {
        let name = field.name().unwrap_or("").to_string();
        match name.as_str() {
            "deviceId" => {
                if let Ok(t) = field.text().await {
                    device_id = t.trim().to_string();
                }
            }
            "type" | "mediaType" => {
                if let Ok(t) = field.text().await {
                    media_type = if t.trim() == "video" { "video".into() } else { "image".into() };
                }
            }
            "source" => {
                if let Ok(t) = field.text().await {
                    if !t.trim().is_empty() {
                        source = t.trim().to_string();
                    }
                }
            }
            "file" => {
                if let Some(fname) = field.file_name() {
                    if !fname.trim().is_empty() {
                        filename = fname.trim().to_string();
                    }
                }
                if let Some(ct) = field.content_type() {
                    mime_type = ct.to_string();
                }
                if let Ok(bytes) = field.bytes().await {
                    file_bytes = Some(bytes.to_vec());
                }
            }
            _ => {}
        }
    }

    let Some(bytes) = file_bytes else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "success": false, "message": "No media file received" })),
        );
    };

    let media_id = Uuid::new_v4();
    let dir = PathBuf::from("./uploads/media");
    if let Err(e) = tokio::fs::create_dir_all(&dir).await {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "success": false, "message": format!("Storage init failed: {}", e) })),
        );
    }

    let safe_name = filename.replace(['/', '\\', '\0'], "_");
    let storage_path = dir.join(format!("{}_{}", media_id, safe_name));
    if let Err(e) = tokio::fs::write(&storage_path, &bytes).await {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "success": false, "message": format!("Failed to save file: {}", e) })),
        );
    }

    let size_bytes = bytes.len() as i64;
    let storage_str = storage_path.to_string_lossy().to_string();
    let res = sqlx::query(
        "INSERT INTO media_assets (id, user_id, device_id, media_type, source, filename, mime_type, size_bytes, storage_path)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)",
    )
    .bind(media_id)
    .bind(auth.id)
    .bind(&device_id)
    .bind(&media_type)
    .bind(&source)
    .bind(&safe_name)
    .bind(&mime_type)
    .bind(size_bytes)
    .bind(&storage_str)
    .execute(&state.db)
    .await;

    match res {
        Ok(_) => (
            StatusCode::OK,
            Json(json!({
                "success": true,
                "item": {
                    "id": media_id,
                    "deviceId": device_id,
                    "type": media_type,
                    "source": source,
                    "filename": safe_name,
                    "mimeType": mime_type,
                    "size": size_bytes,
                    "url": format!("/api/media/{}", media_id),
                }
            })),
        ),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "success": false, "error": e.to_string() })),
        ),
    }
}

async fn get_media(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<Uuid>,
) -> impl IntoResponse {
    let see_all = auth.role == "admin" && auth.admin_unlocked;
    let row = sqlx::query_as::<_, (Uuid, String, String, String)>(
        "SELECT user_id, filename, mime_type, storage_path FROM media_assets WHERE id = $1",
    )
    .bind(id)
    .fetch_optional(&state.db)
    .await
    .ok()
    .flatten();

    let Some((owner_id, filename, mime_type, storage_path)) = row else {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({ "success": false, "message": "Media not found" })),
        )
            .into_response();
    };

    if !see_all && owner_id != auth.id {
        return (
            StatusCode::FORBIDDEN,
            Json(json!({ "success": false, "message": "Access denied" })),
        )
            .into_response();
    }

    match tokio::fs::read(&storage_path).await {
        Ok(bytes) => {
            let mut headers = HeaderMap::new();
            if let Ok(ct) = mime_type.parse() {
                headers.insert(header::CONTENT_TYPE, ct);
            }
            if let Ok(cd) = format!("inline; filename=\"{}\"", filename).parse() {
                headers.insert(header::CONTENT_DISPOSITION, cd);
            }
            (StatusCode::OK, headers, bytes).into_response()
        }
        Err(_) => (
            StatusCode::NOT_FOUND,
            Json(json!({ "success": false, "message": "Media file missing on disk" })),
        )
            .into_response(),
    }
}

async fn delete_media(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<Uuid>,
) -> impl IntoResponse {
    let see_all = auth.role == "admin" && auth.admin_unlocked;
    let path_opt = sqlx::query_scalar::<_, String>(
        "DELETE FROM media_assets WHERE id = $1 AND ($2 OR user_id = $3) RETURNING storage_path",
    )
    .bind(id)
    .bind(see_all)
    .bind(auth.id)
    .fetch_optional(&state.db)
    .await
    .ok()
    .flatten();

    if let Some(p) = path_opt {
        let _ = tokio::fs::remove_file(p).await;
    }
    Json(json!({ "success": true }))
}
