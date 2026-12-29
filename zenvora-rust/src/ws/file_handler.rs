use serde_json::Value;

use crate::state::AppState;

pub fn try_resolve_file_waiter(state: &AppState, pkt: &Value) {
    let req_id_opt = pkt
        .get("file_result")
        .and_then(|fr| fr.get("request_id").or_else(|| fr.get("_requestId")))
        .and_then(|v| v.as_str())
        .or_else(|| {
            pkt.get("request_id")
                .or_else(|| pkt.get("_requestId"))
                .and_then(|v| v.as_str())
        });

    if let Some(req_id) = req_id_opt {
        if let Some((_, waiter)) = state.hub.file_waiters.remove(req_id) {
            let _ = waiter.send(pkt.clone());
        }
    }
}
