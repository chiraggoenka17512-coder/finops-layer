pub mod auth;
pub mod config;
pub mod db;
pub mod sample_data;

mod tax;
mod ingest;
mod rules;
mod compliance;
// M3 orchestration & API modules: sandbox, adapters, manifest, agent, watcher, voice, api

use crate::config::AppConfig;
use crate::db::Db;
use axum::extract::{FromRef, State};
use axum::http::StatusCode;
use axum::response::IntoResponse;
use axum::routing::get;
use axum::{Json, Router};
use serde_json::json;
use std::sync::Arc;

#[derive(Clone, FromRef)]
pub struct M1State {
    pub config: Arc<AppConfig>,
    pub db: Db,
}

async fn health_handler(State(state): State<M1State>) -> impl IntoResponse {
    let db_ok = state.db.health_check().await.is_ok();
    let status = if db_ok {
        StatusCode::OK
    } else {
        StatusCode::SERVICE_UNAVAILABLE
    };
    let watch_dirs: Vec<String> = state
        .config
        .watch_dirs
        .iter()
        .map(|p| p.to_string_lossy().to_string())
        .collect();
    (
        status,
        Json(json!({
            "ok": db_ok,
            "db": if db_ok { "ok" } else { "error" },
            "watcher_dirs": watch_dirs,
            "llm_provider": state.config.llm_provider,
            "voice_provider": state.config.voice_provider,
        })),
    )
}

pub fn build_m1_router(config: Arc<AppConfig>, db: Db) -> Router {
    let state = M1State { config, db };
    Router::new()
        .route("/api/health", get(health_handler))
        .merge(auth::router::<M1State>())
        .with_state(state)
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::Body;
    use axum::http::Request;
    use http_body_util::BodyExt;
    use std::collections::HashMap;
    use tower::ServiceExt;

    #[tokio::test]
    async fn health_endpoint_reports_db_ok_and_config_fields() {
        let map: HashMap<&str, &str> = [
            ("WATCH_DIRS", "./data/watch,./data/extra"),
            ("LLM_PROVIDER", "scripted"),
            ("VOICE_PROVIDER", "browser"),
        ]
        .into_iter()
        .collect();
        let cfg = Arc::new(AppConfig::from_lookup(|k| {
            map.get(k).map(|v| (*v).to_string())
        }));
        let db = Db::open_in_memory().unwrap();
        let app = build_m1_router(cfg, db);

        let res = app
            .oneshot(
                Request::builder()
                    .uri("/api/health")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        let bytes = res.into_body().collect().await.unwrap().to_bytes();
        let body: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(body["ok"], true);
        assert_eq!(body["db"], "ok");
        assert_eq!(body["llm_provider"], "scripted");
        assert_eq!(body["voice_provider"], "browser");
        assert_eq!(body["watcher_dirs"].as_array().unwrap().len(), 2);
    }
}
