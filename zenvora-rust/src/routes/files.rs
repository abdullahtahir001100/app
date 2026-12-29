use axum::{
    extract::{Multipart, Path, Query, State, ws::Message},
    http::StatusCode,
    response::IntoResponse,
    routing::{delete, get, patch, post},
    Json, Router,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{path::PathBuf, time::Duration};
use tokio::sync::oneshot;
use uuid::Uuid;

use crate::{auth::AuthUser, state::AppState};

const FILE_ACTION_TOKENS: &[&str] = &[
    "FILE_GET_ROOTS",
    "FILE_LIST_DIR",
    "FILE_READ_TEXT",
    "FILE_WRITE_TEXT",
    "FILE_DOWNLOAD",
    "FILE_UPLOAD",
    "FILE_DELETE",
    "FILE_RENAME",
    "FILE_MOVE",
    "FILE_COPY",
    "FILE_MKDIR",
    "FILE_SEARCH",
    "FILE_COMPRESS",
    "FILE_DECOMPRESS",
    "FILE_GET_METADATA",
    "FILE_SET_METADATA",
    "FILE_GET_PERMISSIONS",
    "FILE_SET_PERMISSIONS",
    "FILE_VIDEO_THUMB",
    "FILE_IMAGE_THUMB",
];

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/", get(list_files).post(create_file))
        .route("/list", get(list_files))
        .route("/browse", get(browse_files))
        .route("/trash", get(list_trash))
        .route("/folders", get(list_folders).post(create_folder))
        .route("/folders/:id", delete(delete_folder))
        .route("/upload", post(upload_vault_file))
        .route("/:id/rename", patch(rename_item))
        .route("/:id/move", patch(move_item))
        .route("/:id/share", post(share_item))
        .route("/:id/restore", post(restore_item))
        .route("/:id/permanent", delete(permanent_delete_item))
        .route("/:id", delete(delete_file))
        .route("/exec", post(exec_file_command))
        .route("/chunked-upload", post(chunked_upload))
}

#[derive(Deserialize)]
struct ListQuery {
    path: Option<String>,
    folder: Option<String>,
    #[serde(rename = "deviceId")]
    device_id: Option<String>,
}

#[derive(Deserialize)]
struct CreateFileReq {
    #[serde(rename = "parentPath")]
    parent_path: Option<String>,
    #[serde(rename = "deviceId")]
    device_id: Option<String>,
    name: String,
    #[serde(rename = "isDir")]
    is_dir: Option<bool>,
    #[serde(rename = "sizeBytes")]
    size_bytes: Option<i64>,
    #[serde(rename = "mimeType")]
    mime_type: Option<String>,
}

#[derive(Deserialize)]
struct CreateFolderReq {
    name: String,
    #[serde(rename = "parentPath")]
    parent_path: Option<String>,
    folder: Option<String>,
    #[serde(rename = "deviceId")]
    device_id: Option<String>,
}

#[derive(Deserialize)]
struct RenameReq {
    name: String,
}

#[derive(Deserialize)]
struct MoveReq {
    #[serde(rename = "parentPath")]
    parent_path: Option<String>,
    folder: Option<String>,
}

#[derive(Deserialize)]
struct FileExecReq {
    action: String,
    #[serde(rename = "targetDeviceId")]
    target_device_id: String,
    payload: Option<Value>,
}

async fn query_vault_rows(
    state: &AppState,
    auth: &AuthUser,
    device_filter: Option<&str>,
    folder_filter: Option<&str>,
    trashed: bool,
    dirs_only: Option<bool>,
) -> Vec<Value> {
    let rows = sqlx::query_as::<_, (Uuid, String, String, String, bool, i64, String, Option<String>, chrono::DateTime<chrono::Utc>)>(
        "SELECT id, device_id, parent_path, name, is_dir, size_bytes, mime_type, shared_token, updated_at
         FROM virtual_files
         WHERE user_id = $1
           AND is_trashed = $2
           AND ($3::text IS NULL OR device_id = $3 OR device_id = '')
           AND ($4::text IS NULL OR parent_path = $4)
           AND ($5::boolean IS NULL OR is_dir = $5)
         ORDER BY is_dir DESC, name ASC",
    )
    .bind(auth.id)
    .bind(trashed)
    .bind(device_filter)
    .bind(folder_filter)
    .bind(dirs_only)
    .fetch_all(&state.db)
    .await
    .unwrap_or_default();

    rows.into_iter()
        .map(
            |(id, device_id, parent_path, name, is_dir, size_bytes, mime_type, shared_token, updated_at)| {
                json!({
                    "id": id,
                    "deviceId": device_id,
                    "parentPath": parent_path,
                    "folder": parent_path,
                    "name": name,
                    "isDir": is_dir,
                    "type": if is_dir { "folder" } else { "file" },
                    "size": size_bytes,
                    "sizeBytes": size_bytes,
                    "mimeType": mime_type,
                    "sharedToken": shared_token,
                    "updatedAt": updated_at.to_rfc3339(),
                })
            },
        )
        .collect()
}

async fn list_files(
    State(state): State<AppState>,
    auth: AuthUser,
    Query(q): Query<ListQuery>,
) -> impl IntoResponse {
    let parent = q.folder.or(q.path).unwrap_or_else(|| "/".to_string());
    let dev = q.device_id.as_deref().filter(|s| !s.trim().is_empty());
    let items = query_vault_rows(&state, &auth, dev, Some(&parent), false, None).await;
    Json(json!({ "success": true, "files": items, "items": items }))
}

async fn browse_files(
    State(state): State<AppState>,
    auth: AuthUser,
    Query(q): Query<ListQuery>,
) -> impl IntoResponse {
    let folder = q.folder.or(q.path).unwrap_or_else(|| "/".to_string());
    let dev = q.device_id.as_deref().filter(|s| !s.trim().is_empty());
    let items = query_vault_rows(&state, &auth, dev, Some(&folder), false, None).await;
    let folders: Vec<Value> = items
        .iter()
        .filter(|v| v.get("isDir").and_then(|b| b.as_bool()).unwrap_or(false))
        .cloned()
        .collect();
    let files: Vec<Value> = items
        .iter()
        .filter(|v| !v.get("isDir").and_then(|b| b.as_bool()).unwrap_or(false))
        .cloned()
        .collect();
    Json(json!({ "success": true, "folder": folder, "folders": folders, "files": files, "items": items }))
}

async fn list_folders(
    State(state): State<AppState>,
    auth: AuthUser,
    Query(q): Query<ListQuery>,
) -> impl IntoResponse {
    let dev = q.device_id.as_deref().filter(|s| !s.trim().is_empty());
    let folders = query_vault_rows(&state, &auth, dev, None, false, Some(true)).await;
    Json(json!({ "success": true, "folders": folders }))
}

async fn list_trash(
    State(state): State<AppState>,
    auth: AuthUser,
    Query(q): Query<ListQuery>,
) -> impl IntoResponse {
    let dev = q.device_id.as_deref().filter(|s| !s.trim().is_empty());
    let items = query_vault_rows(&state, &auth, dev, None, true, None).await;
    Json(json!({ "success": true, "items": items, "files": items }))
}

async fn create_folder(
    State(state): State<AppState>,
    auth: AuthUser,
    Json(body): Json<CreateFolderReq>,
) -> impl IntoResponse {
    let parent = body.parent_path.or(body.folder).unwrap_or_else(|| "/".to_string());
    let dev = body.device_id.unwrap_or_default();
    let res = sqlx::query_scalar::<_, Uuid>(
        "INSERT INTO virtual_files (user_id, device_id, parent_path, name, is_dir, size_bytes, mime_type)
         VALUES ($1, $2, $3, $4, TRUE, 0, 'inode/directory') RETURNING id",
    )
    .bind(auth.id)
    .bind(dev)
    .bind(&parent)
    .bind(body.name.trim())
    .fetch_one(&state.db)
    .await;

    match res {
        Ok(id) => (
            StatusCode::CREATED,
            Json(json!({ "success": true, "folder": { "id": id, "name": body.name, "parentPath": parent, "isDir": true } })),
        ),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "success": false, "message": e.to_string() })),
        ),
    }
}

async fn delete_folder(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<Uuid>,
) -> impl IntoResponse {
    let _ = sqlx::query("UPDATE virtual_files SET is_trashed = TRUE, updated_at = NOW() WHERE id = $1 AND user_id = $2")
        .bind(id)
        .bind(auth.id)
        .execute(&state.db)
        .await;
    Json(json!({ "success": true }))
}

async fn upload_vault_file(
    State(state): State<AppState>,
    auth: AuthUser,
    mut multipart: Multipart,
) -> impl IntoResponse {
    let mut device_id = String::new();
    let mut folder = "/".to_string();
    let mut filename = format!("vault_{}.bin", Uuid::new_v4());
    let mut mime_type = "application/octet-stream".to_string();
    let mut file_bytes: Option<Vec<u8>> = None;

    while let Ok(Some(field)) = multipart.next_field().await {
        let name = field.name().unwrap_or("").to_string();
        match name.as_str() {
            "deviceId" => {
                if let Ok(t) = field.text().await {
                    device_id = t.trim().to_string();
                }
            }
            "folder" | "parentPath" => {
                if let Ok(t) = field.text().await {
                    if !t.trim().is_empty() {
                        folder = t.trim().to_string();
                    }
                }
            }
            "file" => {
                if let Some(f) = field.file_name() {
                    if !f.trim().is_empty() {
                        filename = f.trim().replace(['/', '\\', '\0'], "_");
                    }
                }
                if let Some(ct) = field.content_type() {
                    mime_type = ct.to_string();
                }
                if let Ok(b) = field.bytes().await {
                    file_bytes = Some(b.to_vec());
                }
            }
            _ => {}
        }
    }

    let Some(bytes) = file_bytes else {
        return (StatusCode::BAD_REQUEST, Json(json!({ "success": false, "message": "No file received" })));
    };

    let file_id = Uuid::new_v4();
    let dir = PathBuf::from("./uploads/vault").join(auth.id.to_string());
    let _ = tokio::fs::create_dir_all(&dir).await;
    let storage_path = dir.join(format!("{}_{}", file_id, filename));
    if let Err(e) = tokio::fs::write(&storage_path, &bytes).await {
        return (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "success": false, "message": e.to_string() })));
    }

    let size_bytes = bytes.len() as i64;
    let storage_str = storage_path.to_string_lossy().to_string();
    let _ = sqlx::query(
        "INSERT INTO virtual_files (id, user_id, device_id, parent_path, name, is_dir, size_bytes, mime_type, storage_path)
         VALUES ($1, $2, $3, $4, $5, FALSE, $6, $7, $8)",
    )
    .bind(file_id)
    .bind(auth.id)
    .bind(&device_id)
    .bind(&folder)
    .bind(&filename)
    .bind(size_bytes)
    .bind(&mime_type)
    .bind(&storage_str)
    .execute(&state.db)
    .await;

    (
        StatusCode::OK,
        Json(json!({
            "success": true,
            "file": {
                "id": file_id,
                "deviceId": device_id,
                "parentPath": folder,
                "name": filename,
                "sizeBytes": size_bytes,
                "mimeType": mime_type
            }
        })),
    )
}

async fn rename_item(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<Uuid>,
    Json(body): Json<RenameReq>,
) -> impl IntoResponse {
    let _ = sqlx::query("UPDATE virtual_files SET name = $1, updated_at = NOW() WHERE id = $2 AND user_id = $3")
        .bind(body.name.trim())
        .bind(id)
        .bind(auth.id)
        .execute(&state.db)
        .await;
    Json(json!({ "success": true, "id": id, "name": body.name }))
}

async fn move_item(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<Uuid>,
    Json(body): Json<MoveReq>,
) -> impl IntoResponse {
    let target = body.parent_path.or(body.folder).unwrap_or_else(|| "/".to_string());
    let _ = sqlx::query("UPDATE virtual_files SET parent_path = $1, updated_at = NOW() WHERE id = $2 AND user_id = $3")
        .bind(&target)
        .bind(id)
        .bind(auth.id)
        .execute(&state.db)
        .await;
    Json(json!({ "success": true, "id": id, "parentPath": target }))
}

async fn share_item(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<Uuid>,
) -> impl IntoResponse {
    let token = Uuid::new_v4().simple().to_string();
    let _ = sqlx::query("UPDATE virtual_files SET shared_token = $1, updated_at = NOW() WHERE id = $2 AND user_id = $3")
        .bind(&token)
        .bind(id)
        .bind(auth.id)
        .execute(&state.db)
        .await;
    Json(json!({ "success": true, "id": id, "shareToken": token }))
}

async fn restore_item(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<Uuid>,
) -> impl IntoResponse {
    let _ = sqlx::query("UPDATE virtual_files SET is_trashed = FALSE, updated_at = NOW() WHERE id = $1 AND user_id = $2")
        .bind(id)
        .bind(auth.id)
        .execute(&state.db)
        .await;
    Json(json!({ "success": true }))
}

async fn permanent_delete_item(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<Uuid>,
) -> impl IntoResponse {
    let path_opt = sqlx::query_scalar::<_, String>(
        "DELETE FROM virtual_files WHERE id = $1 AND user_id = $2 RETURNING storage_path",
    )
    .bind(id)
    .bind(auth.id)
    .fetch_optional(&state.db)
    .await
    .ok()
    .flatten();
    if let Some(p) = path_opt {
        if !p.is_empty() {
            let _ = tokio::fs::remove_file(p).await;
        }
    }
    Json(json!({ "success": true }))
}

async fn create_file(
    State(state): State<AppState>,
    auth: AuthUser,
    Json(body): Json<CreateFileReq>,
) -> impl IntoResponse {
    let res = sqlx::query_scalar::<_, Uuid>(
        "INSERT INTO virtual_files (user_id, device_id, parent_path, name, is_dir, size_bytes, mime_type)
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id",
    )
    .bind(auth.id)
    .bind(body.device_id.unwrap_or_default())
    .bind(body.parent_path.unwrap_or_else(|| "/".to_string()))
    .bind(body.name)
    .bind(body.is_dir.unwrap_or(false))
    .bind(body.size_bytes.unwrap_or(0))
    .bind(body.mime_type.unwrap_or_else(|| "application/octet-stream".to_string()))
    .fetch_one(&state.db)
    .await;

    match res {
        Ok(id) => (StatusCode::CREATED, Json(json!({ "success": true, "id": id }))),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "success": false, "error": e.to_string() }))),
    }
}

async fn delete_file(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<Uuid>,
) -> impl IntoResponse {
    let _ = sqlx::query("UPDATE virtual_files SET is_trashed = TRUE, updated_at = NOW() WHERE id = $1 AND user_id = $2")
        .bind(id)
        .bind(auth.id)
        .execute(&state.db)
        .await;
    Json(json!({ "success": true }))
}

fn has_illegal_control_chars(s: &str) -> bool {
    s.bytes().any(|b| b < 0x20 || b == 0x7f)
}

async fn chunked_upload(
    auth: AuthUser,
    mut multipart: Multipart,
) -> impl IntoResponse {
    let mut upload_id = Uuid::new_v4().to_string();
    let mut chunk_index: usize = 0;
    let mut total_chunks: usize = 1;
    let mut file_name = "upload.bin".to_string();
    let mut data: Option<Vec<u8>> = None;

    while let Ok(Some(field)) = multipart.next_field().await {
        let name = field.name().unwrap_or("").to_string();
        match name.as_str() {
            "uploadId" => {
                if let Ok(t) = field.text().await {
                    if !t.trim().is_empty() {
                        upload_id = t.trim().to_string();
                    }
                }
            }
            "chunkIndex" => {
                if let Ok(t) = field.text().await {
                    chunk_index = t.trim().parse().unwrap_or(0);
                }
            }
            "totalChunks" => {
                if let Ok(t) = field.text().await {
                    total_chunks = t.trim().parse().unwrap_or(1).max(1);
                }
            }
            "fileName" => {
                if let Ok(t) = field.text().await {
                    if !t.trim().is_empty() {
                        file_name = t.trim().replace(['/', '\\', '\0'], "_");
                    }
                }
            }
            "chunk" | "file" => {
                if let Ok(b) = field.bytes().await {
                    data = Some(b.to_vec());
                }
            }
            _ => {}
        }
    }

    let Some(bytes) = data else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "success": false, "message": "No chunk data received" })),
        );
    };

    let safe_id = upload_id.replace(['/', '\\', '.', '\0'], "_");
    let chunk_dir = PathBuf::from("./uploads/chunks").join(&safe_id);
    if let Err(e) = tokio::fs::create_dir_all(&chunk_dir).await {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "success": false, "message": e.to_string() })),
        );
    }

    let chunk_path = chunk_dir.join(format!("{:06}", chunk_index));
    if let Err(e) = tokio::fs::write(&chunk_path, &bytes).await {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "success": false, "message": e.to_string() })),
        );
    }

    if chunk_index + 1 >= total_chunks {
        let final_dir = PathBuf::from("./uploads/files").join(auth.id.to_string());
        let _ = tokio::fs::create_dir_all(&final_dir).await;
        let final_path = final_dir.join(&file_name);
        let mut assembled = Vec::new();
        for idx in 0..total_chunks {
            if let Ok(part) = tokio::fs::read(chunk_dir.join(format!("{:06}", idx))).await {
                assembled.extend_from_slice(&part);
            }
        }
        let _ = tokio::fs::write(&final_path, &assembled).await;
        let _ = tokio::fs::remove_dir_all(&chunk_dir).await;
        return (
            StatusCode::OK,
            Json(json!({ "success": true, "completed": true, "fileName": file_name, "size": assembled.len() })),
        );
    }

    (
        StatusCode::OK,
        Json(json!({ "success": true, "completed": false, "chunkIndex": chunk_index })),
    )
}

async fn exec_file_command(
    State(state): State<AppState>,
    auth: AuthUser,
    Json(body): Json<FileExecReq>,
) -> impl IntoResponse {
    let action = body.action.trim();
    let target = body.target_device_id.trim();

    if !FILE_ACTION_TOKENS.contains(&action) {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "success": false, "message": format!("Unsupported file action: {}", action) })),
        );
    }
    if target.is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "success": false, "message": "targetDeviceId is required" })),
        );
    }

    let mut payload = body.payload.unwrap_or_else(|| json!({}));
    if let Some(p) = payload.get("path").and_then(|v| v.as_str()) {
        if has_illegal_control_chars(p) {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({ "success": false, "message": "Invalid characters in file path" })),
            );
        }
    }
    if let Some(dp) = payload.get("dest_path").and_then(|v| v.as_str()) {
        if has_illegal_control_chars(dp) {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({ "success": false, "message": "Invalid characters in destination path" })),
            );
        }
    }
    if let Some(name) = payload.get("name").and_then(|v| v.as_str()) {
        if name.contains("..") || name.contains('/') || name.contains('\\') || name.contains('\0') {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({ "success": false, "message": "Invalid filename format" })),
            );
        }
    }

    let see_all = auth.role == "admin" && auth.admin_unlocked;
    let agent_tx = {
        let Some(agent) = state.hub.agents.get(target) else {
            return (
                StatusCode::SERVICE_UNAVAILABLE,
                Json(json!({ "success": false, "message": "Target agent is offline" })),
            );
        };
        if !see_all && agent.user_id != auth.id {
            return (
                StatusCode::FORBIDDEN,
                Json(json!({ "success": false, "message": "Access denied for target device" })),
            );
        }
        agent.tx.clone()
    };

    let request_id = Uuid::new_v4().to_string();
    if let Some(obj) = payload.as_object_mut() {
        obj.insert("request_id".to_string(), Value::String(request_id.clone()));
        obj.insert("_requestId".to_string(), Value::String(request_id.clone()));
    }

    let (tx_waiter, rx_waiter) = oneshot::channel::<Value>();
    state.hub.file_waiters.insert(request_id.clone(), tx_waiter);

    let cmd_pkt = json!({
        "type": "dispatch_control",
        "action": action,
        "targetDeviceId": target,
        "request_id": request_id,
        "payload": payload,
    });

    if agent_tx.try_send(Message::Text(cmd_pkt.to_string())).is_err() {
        state.hub.file_waiters.remove(&request_id);
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(json!({ "success": false, "message": "Failed to send command to agent" })),
        );
    }

    match tokio::time::timeout(Duration::from_secs(20), rx_waiter).await {
        Ok(Ok(packet)) => {
            let file_result = packet.get("file_result").cloned().unwrap_or_else(|| json!({}));
            if let Some(err) = file_result.get("error").and_then(|v| v.as_str()) {
                return (
                    StatusCode::BAD_REQUEST,
                    Json(json!({
                        "success": false,
                        "message": err,
                        "action": packet.get("last_action").cloned().unwrap_or_else(|| json!(action)),
                        "file_result": file_result,
                    })),
                );
            }
            (
                StatusCode::OK,
                Json(json!({
                    "success": true,
                    "action": packet.get("last_action").cloned().unwrap_or_else(|| json!(action)),
                    "status": packet.get("status").cloned().unwrap_or_else(|| json!("OK")),
                    "message": packet.get("message").cloned().unwrap_or(Value::Null),
                    "file_result": file_result,
                })),
            )
        }
        _ => {
            state.hub.file_waiters.remove(&request_id);
            (
                StatusCode::GATEWAY_TIMEOUT,
                Json(json!({ "success": false, "message": "Timed out waiting for agent file response" })),
            )
        }
    }
}
