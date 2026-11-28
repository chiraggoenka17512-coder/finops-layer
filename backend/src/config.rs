use std::env;
use std::path::PathBuf;

#[derive(Clone, Debug)]
pub struct AppConfig {
    pub port: u16,
    pub data_dir: PathBuf,
    pub frontend_dist: PathBuf,
    pub watch_dirs: Vec<PathBuf>,
    pub gmail_sync_interval_mins: u64,
    pub voice_provider: String,
    pub voice_api_key: String,
    pub voice_model: String,
    pub max_agent_steps: usize,
    pub session_secret: String,
    pub operator_user: String,
    pub operator_pass: String,
    pub lead_user: String,
    pub lead_pass: String,
    pub approval_amount_threshold: f64,
    pub llm_provider: String,
    pub llm_base_url: String,
    pub llm_api_key: String,
    pub llm_model: String,
    pub gmail_client_id: String,
    pub gmail_client_secret: String,
    pub gmail_redirect_uri: String,
    pub whatsapp_verify_token: String,
    pub whatsapp_app_secret: String,
    pub company_state_code: String,
}

impl AppConfig {
    pub fn from_env() -> Self {
        let _ = dotenvy::dotenv();
        Self::from_lookup(|k| env::var(k).ok())
    }

    pub fn from_lookup<F>(lookup: F) -> Self
    where
        F: Fn(&str) -> Option<String>,
    {
        let non_empty = |key: &str| -> Option<String> {
            lookup(key)
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
        };

        let data_dir = PathBuf::from(non_empty("DATA_DIR").unwrap_or_else(|| "./data".into()));
        let frontend_dist =
            PathBuf::from(non_empty("FRONTEND_DIST").unwrap_or_else(|| "./frontend/dist".into()));

        let watch_dirs: Vec<PathBuf> = non_empty("WATCH_DIRS")
            .map(|raw| {
                raw.split(',')
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(PathBuf::from)
                    .collect::<Vec<_>>()
            })
            .filter(|dirs| !dirs.is_empty())
            .unwrap_or_else(|| vec![data_dir.join("watch")]);

        let port = non_empty("PORT")
            .and_then(|s| s.parse::<u16>().ok())
            .filter(|&p| p > 0)
            .unwrap_or(8080);

        let gmail_sync_interval_mins = non_empty("GMAIL_SYNC_INTERVAL_MINS")
            .and_then(|s| s.parse::<u64>().ok())
            .unwrap_or(15);

        let max_agent_steps = non_empty("MAX_AGENT_STEPS")
            .and_then(|s| s.parse::<usize>().ok())
            .filter(|&n| n > 0)
            .unwrap_or(12);

        let approval_amount_threshold = non_empty("APPROVAL_AMOUNT_THRESHOLD")
            .and_then(|s| s.parse::<f64>().ok())
            .filter(|v| v.is_finite() && *v >= 0.0)
            .unwrap_or(50_000.0);

        let llm_api_key = non_empty("LLM_API_KEY").unwrap_or_default();
        let voice_api_key = non_empty("VOICE_API_KEY").unwrap_or_else(|| llm_api_key.clone());

        Self {
            port,
            data_dir,
            frontend_dist,
            watch_dirs,
            gmail_sync_interval_mins,
            voice_provider: non_empty("VOICE_PROVIDER")
                .map(|s| s.to_ascii_lowercase())
                .unwrap_or_else(|| "auto".into()),
            voice_api_key,
            voice_model: non_empty("VOICE_MODEL").unwrap_or_default(),
            max_agent_steps,
            session_secret: non_empty("SESSION_SECRET")
                .unwrap_or_else(|| "finops-dev-secret-key-change-me".into()),
            operator_user: non_empty("OPERATOR_USER").unwrap_or_else(|| "operator".into()),
            operator_pass: non_empty("OPERATOR_PASS").unwrap_or_else(|| "operator123".into()),
            lead_user: non_empty("LEAD_USER").unwrap_or_else(|| "lead".into()),
            lead_pass: non_empty("LEAD_PASS").unwrap_or_else(|| "lead123".into()),
            approval_amount_threshold,
            llm_provider: non_empty("LLM_PROVIDER")
                .map(|s| s.to_ascii_lowercase())
                .unwrap_or_else(|| "auto".into()),
            llm_base_url: non_empty("LLM_BASE_URL")
                .unwrap_or_else(|| "https://api.openai.com/v1".into()),
            llm_api_key,
            llm_model: non_empty("LLM_MODEL").unwrap_or_else(|| "gpt-4o-mini".into()),
            gmail_client_id: non_empty("GMAIL_CLIENT_ID").unwrap_or_default(),
            gmail_client_secret: non_empty("GMAIL_CLIENT_SECRET").unwrap_or_default(),
            gmail_redirect_uri: non_empty("GMAIL_REDIRECT_URI")
                .unwrap_or_else(|| "http://localhost:8080/api/intake/gmail/callback".into()),
            whatsapp_verify_token: non_empty("WHATSAPP_VERIFY_TOKEN")
                .unwrap_or_else(|| "finops-verify-token".into()),
            whatsapp_app_secret: non_empty("WHATSAPP_APP_SECRET").unwrap_or_default(),
            company_state_code: non_empty("COMPANY_STATE_CODE").unwrap_or_else(|| "27".into()),
        }
    }

    pub fn effective_voice_api_key(&self) -> Option<&str> {
        let key = if !self.voice_api_key.trim().is_empty() {
            self.voice_api_key.trim()
        } else {
            self.llm_api_key.trim()
        };
        if key.is_empty() {
            None
        } else {
            Some(key)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    fn config_from_pairs(pairs: &[(&str, &str)]) -> AppConfig {
        let map: HashMap<&str, &str> = pairs.iter().copied().collect();
        AppConfig::from_lookup(|k| map.get(k).map(|v| (*v).to_string()))
    }

    #[test]
    fn test_config_defaults() {
        let cfg = config_from_pairs(&[]);
        assert_eq!(cfg.port, 8080);
        assert_eq!(cfg.data_dir, PathBuf::from("./data"));
        assert_eq!(cfg.frontend_dist, PathBuf::from("./frontend/dist"));
        assert_eq!(cfg.watch_dirs, vec![PathBuf::from("./data/watch")]);
        assert_eq!(cfg.gmail_sync_interval_mins, 15);
        assert_eq!(cfg.voice_provider, "auto");
        assert_eq!(cfg.voice_api_key, "");
        assert_eq!(cfg.voice_model, "");
        assert_eq!(cfg.max_agent_steps, 12);
        assert_eq!(cfg.company_state_code, "27");
        assert!((cfg.approval_amount_threshold - 50_000.0).abs() < f64::EPSILON);
        assert_eq!(cfg.effective_voice_api_key(), None);
    }

    #[test]
    fn test_watch_dirs_parsing_and_data_dir_fallback() {
        let cfg = config_from_pairs(&[("WATCH_DIRS", " ./a , /b ,, ./c ")]);
        assert_eq!(
            cfg.watch_dirs,
            vec![
                PathBuf::from("./a"),
                PathBuf::from("/b"),
                PathBuf::from("./c"),
            ]
        );

        let cfg_fallback = config_from_pairs(&[("DATA_DIR", "/app/data"), ("WATCH_DIRS", " , ")]);
        assert_eq!(
            cfg_fallback.watch_dirs,
            vec![PathBuf::from("/app/data/watch")]
        );
    }

    #[test]
    fn test_voice_api_key_fallback_to_llm_key() {
        let cfg = config_from_pairs(&[("LLM_API_KEY", "sk-llm"), ("VOICE_API_KEY", "")]);
        assert_eq!(cfg.voice_api_key, "sk-llm");
        assert_eq!(cfg.effective_voice_api_key(), Some("sk-llm"));

        let cfg_override =
            config_from_pairs(&[("LLM_API_KEY", "sk-llm"), ("VOICE_API_KEY", "sk-voice")]);
        assert_eq!(cfg_override.voice_api_key, "sk-voice");
        assert_eq!(cfg_override.effective_voice_api_key(), Some("sk-voice"));
    }

    #[test]
    fn test_invalid_numeric_env_values_fall_back_safely() {
        let cfg = config_from_pairs(&[
            ("PORT", "abc"),
            ("MAX_AGENT_STEPS", "0"),
            ("APPROVAL_AMOUNT_THRESHOLD", "NaN"),
            ("GMAIL_SYNC_INTERVAL_MINS", "-5"),
        ]);
        assert_eq!(cfg.port, 8080);
        assert_eq!(cfg.max_agent_steps, 12);
        assert!((cfg.approval_amount_threshold - 50_000.0).abs() < f64::EPSILON);
        assert_eq!(cfg.gmail_sync_interval_mins, 15);

        let cfg_zero_port = config_from_pairs(&[("PORT", "0"), ("GMAIL_SYNC_INTERVAL_MINS", "0")]);
        assert_eq!(cfg_zero_port.port, 8080);
        assert_eq!(cfg_zero_port.gmail_sync_interval_mins, 0);
    }
}
