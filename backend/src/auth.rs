use crate::config::AppConfig;
use axum::extract::{FromRef, FromRequestParts, State};
use axum::http::request::Parts;
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use chrono::Utc;
use hmac::{Hmac, Mac};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::fmt;
use std::str::FromStr;
use std::sync::Arc;

pub const SESSION_COOKIE_NAME: &str = "finops_session";
pub const SESSION_TTL_SECS: i64 = 86_400;

type HmacSha256 = Hmac<Sha256>;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Role {
    FinanceOperator,
    FinanceLead,
}

impl Role {
    pub fn as_str(&self) -> &'static str {
        match self {
            Role::FinanceOperator => "finance_operator",
            Role::FinanceLead => "finance_lead",
        }
    }

    pub fn is_lead(self) -> bool {
        matches!(self, Role::FinanceLead)
    }
}

impl fmt::Display for Role {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl FromStr for Role {
    type Err = AuthError;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s.trim() {
            "finance_operator" => Ok(Role::FinanceOperator),
            "finance_lead" => Ok(Role::FinanceLead),
            other => Err(AuthError::InvalidRole(other.to_string())),
        }
    }
}

#[derive(Debug)]
pub enum AuthError {
    Unauthenticated,
    Forbidden,
    InvalidCredentials,
    InvalidRole(String),
}

impl fmt::Display for AuthError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            AuthError::Unauthenticated => write!(f, "authentication required"),
            AuthError::Forbidden => write!(f, "finance_lead role required"),
            AuthError::InvalidCredentials => write!(f, "invalid username or password"),
            AuthError::InvalidRole(r) => write!(f, "invalid role: {r}"),
        }
    }
}

impl std::error::Error for AuthError {}

impl IntoResponse for AuthError {
    fn into_response(self) -> Response {
        let status = match &self {
            AuthError::Unauthenticated | AuthError::InvalidCredentials => StatusCode::UNAUTHORIZED,
            AuthError::Forbidden => StatusCode::FORBIDDEN,
            AuthError::InvalidRole(_) => StatusCode::BAD_REQUEST,
        };
        (status, Json(json!({ "error": self.to_string() }))).into_response()
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SessionClaims {
    pub username: String,
    pub role: Role,
    pub exp: i64,
}

#[derive(Debug, Clone)]
pub struct AuthUser {
    pub username: String,
    pub role: Role,
}

#[derive(Debug, Clone)]
pub struct RequireLead(pub AuthUser);

#[derive(Debug, Deserialize)]
pub struct LoginRequest {
    pub username: String,
    pub password: String,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct LoginResponse {
    pub username: String,
    pub role: Role,
    pub approval_threshold: f64,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct MeResponse {
    pub username: String,
    pub role: Role,
    pub approval_threshold: f64,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct LogoutResponse {
    pub ok: bool,
}

fn constant_time_str_eq(a: &str, b: &str) -> bool {
    let hash_a = Sha256::digest(a.as_bytes());
    let hash_b = Sha256::digest(b.as_bytes());
    let mut diff: u8 = 0;
    for (x, y) in hash_a.iter().zip(hash_b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

pub fn authenticate_credentials(
    cfg: &AppConfig,
    username: &str,
    password: &str,
) -> Option<(String, Role)> {
    if username.is_empty() || password.is_empty() {
        return None;
    }
    if constant_time_str_eq(username, &cfg.lead_user)
        && constant_time_str_eq(password, &cfg.lead_pass)
    {
        return Some((cfg.lead_user.clone(), Role::FinanceLead));
    }
    if constant_time_str_eq(username, &cfg.operator_user)
        && constant_time_str_eq(password, &cfg.operator_pass)
    {
        return Some((cfg.operator_user.clone(), Role::FinanceOperator));
    }
    None
}

pub fn sign_session_token(secret: &str, username: &str, role: Role, ttl_secs: i64) -> String {
    let exp = Utc::now().timestamp() + ttl_secs;
    let claims = SessionClaims {
        username: username.to_string(),
        role,
        exp,
    };
    let payload_json = serde_json::to_string(&claims).expect("SessionClaims serialization");
    let payload_hex = hex::encode(payload_json.as_bytes());
    let mut mac = HmacSha256::new_from_slice(secret.as_bytes())
        .expect("HMAC-SHA256 accepts keys of any length");
    mac.update(payload_hex.as_bytes());
    let sig_hex = hex::encode(mac.finalize().into_bytes());
    format!("{payload_hex}.{sig_hex}")
}

pub fn verify_session_token(secret: &str, token: &str) -> Option<SessionClaims> {
    let (payload_hex, sig_hex) = token.split_once('.')?;
    if payload_hex.is_empty() || sig_hex.is_empty() || sig_hex.contains('.') {
        return None;
    }
    let sig_bytes = hex::decode(sig_hex).ok()?;
    let mut mac = HmacSha256::new_from_slice(secret.as_bytes()).ok()?;
    mac.update(payload_hex.as_bytes());
    mac.verify_slice(&sig_bytes).ok()?;

    let payload_bytes = hex::decode(payload_hex).ok()?;
    let claims: SessionClaims = serde_json::from_slice(&payload_bytes).ok()?;
    if claims.exp <= Utc::now().timestamp() {
        return None;
    }
    Some(claims)
}

pub fn extract_cookie(headers: &HeaderMap, name: &str) -> Option<String> {
    for value in headers.get_all(header::COOKIE) {
        let Ok(raw) = value.to_str() else {
            continue;
        };
        for pair in raw.split(';') {
            let trimmed = pair.trim();
            if let Some((k, v)) = trimmed.split_once('=') {
                if k.trim() == name {
                    return Some(v.trim().to_string());
                }
            }
        }
    }
    None
}

#[axum::async_trait]
impl<S> FromRequestParts<S> for AuthUser
where
    Arc<AppConfig>: FromRef<S>,
    S: Send + Sync,
{
    type Rejection = AuthError;

    async fn from_request_parts(parts: &mut Parts, state: &S) -> Result<Self, Self::Rejection> {
        let config = Arc::<AppConfig>::from_ref(state);
        let token = extract_cookie(&parts.headers, SESSION_COOKIE_NAME)
            .ok_or(AuthError::Unauthenticated)?;
        let claims = verify_session_token(&config.session_secret, &token)
            .ok_or(AuthError::Unauthenticated)?;
        Ok(AuthUser {
            username: claims.username,
            role: claims.role,
        })
    }
}

#[axum::async_trait]
impl<S> FromRequestParts<S> for RequireLead
where
    Arc<AppConfig>: FromRef<S>,
    S: Send + Sync,
{
    type Rejection = AuthError;

    async fn from_request_parts(parts: &mut Parts, state: &S) -> Result<Self, Self::Rejection> {
        let user = AuthUser::from_request_parts(parts, state).await?;
        if !user.role.is_lead() {
            return Err(AuthError::Forbidden);
        }
        Ok(RequireLead(user))
    }
}

async fn login_handler(
    State(config): State<Arc<AppConfig>>,
    Json(req): Json<LoginRequest>,
) -> Response {
    let Some((username, role)) = authenticate_credentials(&config, &req.username, &req.password)
    else {
        return AuthError::InvalidCredentials.into_response();
    };

    let token = sign_session_token(&config.session_secret, &username, role, SESSION_TTL_SECS);
    let cookie = format!(
        "{SESSION_COOKIE_NAME}={token}; HttpOnly; SameSite=Lax; Path=/; Max-Age={SESSION_TTL_SECS}"
    );
    (
        StatusCode::OK,
        [(header::SET_COOKIE, cookie)],
        Json(LoginResponse {
            username,
            role,
            approval_threshold: config.approval_amount_threshold,
        }),
    )
        .into_response()
}

async fn logout_handler() -> Response {
    let cookie = format!("{SESSION_COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0");
    (
        StatusCode::OK,
        [(header::SET_COOKIE, cookie)],
        Json(LogoutResponse { ok: true }),
    )
        .into_response()
}

async fn me_handler(State(config): State<Arc<AppConfig>>, user: AuthUser) -> Json<MeResponse> {
    Json(MeResponse {
        username: user.username,
        role: user.role,
        approval_threshold: config.approval_amount_threshold,
    })
}

pub fn router<S>() -> Router<S>
where
    Arc<AppConfig>: FromRef<S>,
    S: Clone + Send + Sync + 'static,
{
    Router::new()
        .route("/api/auth/login", post(login_handler))
        .route("/api/auth/logout", post(logout_handler))
        .route("/api/auth/me", get(me_handler))
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::Body;
    use axum::http::Request;
    use http_body_util::BodyExt;
    use std::collections::HashMap;
    use tower::ServiceExt;

    fn test_config() -> Arc<AppConfig> {
        let map: HashMap<&str, &str> = [
            ("SESSION_SECRET", "unit-test-secret-key-0123456789"),
            ("OPERATOR_USER", "operator"),
            ("OPERATOR_PASS", "operator123"),
            ("LEAD_USER", "lead"),
            ("LEAD_PASS", "lead123"),
            ("APPROVAL_AMOUNT_THRESHOLD", "50000"),
        ]
        .into_iter()
        .collect();
        Arc::new(AppConfig::from_lookup(|k| {
            map.get(k).map(|v| (*v).to_string())
        }))
    }

    async fn lead_only_handler(RequireLead(user): RequireLead) -> Json<serde_json::Value> {
        Json(json!({ "ok": true, "user": user.username }))
    }

    fn test_app(cfg: Arc<AppConfig>) -> Router {
        router()
            .route("/lead-only", get(lead_only_handler))
            .with_state(cfg)
    }

    async fn body_json(res: Response) -> serde_json::Value {
        let bytes = res.into_body().collect().await.unwrap().to_bytes();
        serde_json::from_slice(&bytes).unwrap()
    }

    fn extract_session_cookie_pair(set_cookie: &str) -> String {
        set_cookie
            .split(';')
            .next()
            .unwrap()
            .trim()
            .to_string()
    }

    #[tokio::test]
    async fn login_valid_operator_and_lead_sets_expected_cookie_attributes() {
        let cfg = test_config();

        for (user, pass, expected_role) in [
            ("operator", "operator123", "finance_operator"),
            ("lead", "lead123", "finance_lead"),
        ] {
            let app = test_app(Arc::clone(&cfg));
            let req = Request::builder()
                .method("POST")
                .uri("/api/auth/login")
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(
                    json!({ "username": user, "password": pass }).to_string(),
                ))
                .unwrap();

            let res = app.oneshot(req).await.unwrap();
            assert_eq!(res.status(), StatusCode::OK);

            let set_cookie = res
                .headers()
                .get(header::SET_COOKIE)
                .expect("Set-Cookie header present")
                .to_str()
                .unwrap()
                .to_string();
            assert!(set_cookie.starts_with("finops_session="));
            assert!(set_cookie.contains("HttpOnly"));
            assert!(set_cookie.contains("SameSite=Lax"));
            assert!(set_cookie.contains("Path=/"));
            assert!(set_cookie.contains("Max-Age=86400"));

            let payload = body_json(res).await;
            assert_eq!(payload["username"], user);
            assert_eq!(payload["role"], expected_role);
            assert_eq!(payload["approval_threshold"], 50_000.0);
        }
    }

    #[tokio::test]
    async fn login_invalid_credentials_returns_401_without_cookie() {
        let cfg = test_config();
        for (user, pass) in [
            ("operator", "wrongpass"),
            ("unknown", "operator123"),
            ("", ""),
            ("lead", "operator123"),
        ] {
            let app = test_app(Arc::clone(&cfg));
            let req = Request::builder()
                .method("POST")
                .uri("/api/auth/login")
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(
                    json!({ "username": user, "password": pass }).to_string(),
                ))
                .unwrap();
            let res = app.oneshot(req).await.unwrap();
            assert_eq!(res.status(), StatusCode::UNAUTHORIZED);
            assert!(res.headers().get(header::SET_COOKIE).is_none());
        }
    }

    #[tokio::test]
    async fn tampered_hmac_and_wrong_secret_rejected() {
        let cfg = test_config();
        let token = sign_session_token(&cfg.session_secret, "lead", Role::FinanceLead, 3600);
        assert!(verify_session_token(&cfg.session_secret, &token).is_some());

        // Tamper signature char
        let (p, s) = token.split_once('.').unwrap();
        let last_flipped = if s.ends_with('a') { 'b' } else { 'a' };
        let tampered_sig = format!("{p}.{}{}", &s[..s.len() - 1], last_flipped);
        assert!(verify_session_token(&cfg.session_secret, &tampered_sig).is_none());

        // Tamper payload
        let first_flipped = if p.starts_with('a') { 'b' } else { 'a' };
        let tampered_payload = format!("{}{}.{s}", first_flipped, &p[1..]);
        assert!(verify_session_token(&cfg.session_secret, &tampered_payload).is_none());

        // Wrong secret
        let wrong_secret_token =
            sign_session_token("different-secret", "lead", Role::FinanceLead, 3600);
        assert!(verify_session_token(&cfg.session_secret, &wrong_secret_token).is_none());

        let app = test_app(Arc::clone(&cfg));
        let req = Request::builder()
            .method("GET")
            .uri("/api/auth/me")
            .header(header::COOKIE, format!("finops_session={tampered_sig}"))
            .body(Body::empty())
            .unwrap();
        let res = app.oneshot(req).await.unwrap();
        assert_eq!(res.status(), StatusCode::UNAUTHORIZED);
    }

    #[tokio::test]
    async fn expired_session_token_rejected() {
        let cfg = test_config();
        let expired = sign_session_token(&cfg.session_secret, "lead", Role::FinanceLead, -60);
        assert!(verify_session_token(&cfg.session_secret, &expired).is_none());

        let app = test_app(Arc::clone(&cfg));
        let req = Request::builder()
            .method("GET")
            .uri("/api/auth/me")
            .header(header::COOKIE, format!("finops_session={expired}"))
            .body(Body::empty())
            .unwrap();
        let res = app.oneshot(req).await.unwrap();
        assert_eq!(res.status(), StatusCode::UNAUTHORIZED);
    }

    #[tokio::test]
    async fn extractors_auth_user_and_require_lead_enforce_401_and_403() {
        let cfg = test_config();

        // Unauthenticated -> 401 on /api/auth/me and /lead-only
        let res_me_unauth = test_app(Arc::clone(&cfg))
            .oneshot(
                Request::builder()
                    .uri("/api/auth/me")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(res_me_unauth.status(), StatusCode::UNAUTHORIZED);

        let res_lead_unauth = test_app(Arc::clone(&cfg))
            .oneshot(
                Request::builder()
                    .uri("/lead-only")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(res_lead_unauth.status(), StatusCode::UNAUTHORIZED);

        // Operator -> 200 on /api/auth/me, 403 on /lead-only
        let op_token =
            sign_session_token(&cfg.session_secret, "operator", Role::FinanceOperator, 3600);
        let op_cookie = format!("finops_session={op_token}");

        let res_me_op = test_app(Arc::clone(&cfg))
            .oneshot(
                Request::builder()
                    .uri("/api/auth/me")
                    .header(header::COOKIE, &op_cookie)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(res_me_op.status(), StatusCode::OK);

        let res_lead_op = test_app(Arc::clone(&cfg))
            .oneshot(
                Request::builder()
                    .uri("/lead-only")
                    .header(header::COOKIE, &op_cookie)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(res_lead_op.status(), StatusCode::FORBIDDEN);

        // Lead -> 200 on both
        let lead_token = sign_session_token(&cfg.session_secret, "lead", Role::FinanceLead, 3600);
        let lead_cookie = format!("finops_session={lead_token}");

        let res_lead_ok = test_app(Arc::clone(&cfg))
            .oneshot(
                Request::builder()
                    .uri("/lead-only")
                    .header(header::COOKIE, &lead_cookie)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(res_lead_ok.status(), StatusCode::OK);
    }

    #[tokio::test]
    async fn me_returns_approval_threshold_and_logout_clears_cookie() {
        let cfg = test_config();

        // Login as lead
        let login_res = test_app(Arc::clone(&cfg))
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/auth/login")
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(
                        json!({ "username": "lead", "password": "lead123" }).to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(login_res.status(), StatusCode::OK);
        let cookie_pair = extract_session_cookie_pair(
            login_res
                .headers()
                .get(header::SET_COOKIE)
                .unwrap()
                .to_str()
                .unwrap(),
        );

        // Check /api/auth/me
        let me_res = test_app(Arc::clone(&cfg))
            .oneshot(
                Request::builder()
                    .uri("/api/auth/me")
                    .header(header::COOKIE, &cookie_pair)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(me_res.status(), StatusCode::OK);
        let me_json = body_json(me_res).await;
        assert_eq!(me_json["username"], "lead");
        assert_eq!(me_json["role"], "finance_lead");
        assert_eq!(me_json["approval_threshold"], 50_000.0);

        // Logout clears cookie
        let logout_res = test_app(Arc::clone(&cfg))
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/auth/logout")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(logout_res.status(), StatusCode::OK);
        let clear_cookie = logout_res
            .headers()
            .get(header::SET_COOKIE)
            .unwrap()
            .to_str()
            .unwrap();
        assert!(clear_cookie.contains("finops_session=;"));
        assert!(clear_cookie.contains("Max-Age=0"));
        assert!(clear_cookie.contains("HttpOnly"));
        assert!(clear_cookie.contains("SameSite=Lax"));
        assert!(clear_cookie.contains("Path=/"));
        let logout_json = body_json(logout_res).await;
        assert_eq!(logout_json["ok"], true);
    }

    #[test]
    fn extract_cookie_handles_multiple_cookies() {
        let mut headers = HeaderMap::new();
        headers.insert(
            header::COOKIE,
            "foo=bar; finops_session=abc123.def456; baz=1"
                .parse()
                .unwrap(),
        );
        assert_eq!(
            extract_cookie(&headers, SESSION_COOKIE_NAME),
            Some("abc123.def456".to_string())
        );
        assert_eq!(extract_cookie(&headers, "missing"), None);
    }
}
