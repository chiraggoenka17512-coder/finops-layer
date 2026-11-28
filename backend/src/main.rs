use finops_layer::config::AppConfig;
use finops_layer::db::Db;
use std::sync::Arc;
use tracing_subscriber::EnvFilter;

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    tracing_subscriber::fmt()
        .with_env_filter(
            EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info")),
        )
        .init();

    let config = Arc::new(AppConfig::from_env());

    std::fs::create_dir_all(&config.data_dir)?;
    for dir in &config.watch_dirs {
        std::fs::create_dir_all(dir)?;
    }

    let db = Db::open(&config.data_dir.join("finops.db"))?;
    let seeded_rates = db.seed_gst_rates(&config.data_dir)?;
    tracing::info!(
        port = config.port,
        data_dir = %config.data_dir.display(),
        seeded_rates,
        "finops-layer M1 foundation initialized"
    );

    let app = finops_layer::build_m1_router(Arc::clone(&config), db);
    let addr = format!("0.0.0.0:{}", config.port);
    let listener = tokio::net::TcpListener::bind(&addr).await?;
    tracing::info!("listening on {addr}");
    axum::serve(listener, app).await?;
    Ok(())
}
