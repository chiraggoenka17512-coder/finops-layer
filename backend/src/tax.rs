// Tax module – GST rate lookup and basic utilities.

use serde::{Deserialize, Serialize};
use crate::db::DbPool;

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct GstRate {
    pub hsn_code: String,
    pub cgst: f32,
    pub sgst: f32,
    pub igst: f32,
    pub effective_from: String, // ISO date
    pub version: u32,
}

impl GstRate {
    pub fn total_rate(&self) -> f32 {
        self.cgst + self.sgst + self.igst
    }
}

/// Load GST rates from the JSON file in `data/` directory.
pub async fn load_rates(pool: &DbPool) -> anyhow::Result<()> {
    // Placeholder: In real implementation read the JSON file and insert into DB.
    // For now just return Ok.
    Ok(())
}

// Stub for future tax calculations.
pub fn calculate_tax(amount: f32, rate: f32) -> f32 {
    (amount * rate / 100.0).round()
}
