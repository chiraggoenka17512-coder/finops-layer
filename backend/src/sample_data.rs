use crate::db::{Db, DbError};
use chrono::{Duration, Utc};
use rusqlite::params;
use rust_xlsxwriter::{Format, Workbook};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::path::Path;

#[derive(Debug, Clone, Serialize)]
pub struct SeedSummary {
    pub already_seeded: bool,
    pub records_seeded: usize,
    pub corrections_seeded: usize,
    pub gstr2b_seeded: usize,
    pub rules_seeded: usize,
    pub watch_file_path: String,
}

#[derive(Clone)]
struct SampleInvoice {
    id: &'static str,
    source: &'static str,
    channel: &'static str,
    sender: &'static str,
    vendor_name: &'static str,
    vendor_gstin: &'static str,
    invoice_no: &'static str,
    day_offset: i64,
    hsn_sac: &'static str,
    taxable_amount: f64,
    cgst: f64,
    sgst: f64,
    igst: f64,
    total_amount: f64,
    place_of_supply: &'static str,
    ledger_code: &'static str,
    cost_center: &'static str,
    status: &'static str,
}

fn round2(val: f64) -> f64 {
    (val * 100.0).round() / 100.0
}

#[allow(clippy::too_many_arguments)]
fn make_inv(
    id: &'static str,
    channel: &'static str,
    sender: &'static str,
    vendor_name: &'static str,
    vendor_gstin: &'static str,
    invoice_no: &'static str,
    day_offset: i64,
    hsn_sac: &'static str,
    taxable_amount: f64,
    gst_rate_pct: f64,
    place_of_supply: &'static str,
    ledger_code: &'static str,
    cost_center: &'static str,
    status: &'static str,
) -> SampleInvoice {
    let (cgst, sgst, igst) = if hsn_sac.is_empty() || gst_rate_pct == 0.0 {
        (0.0, 0.0, 0.0)
    } else if place_of_supply == "27" {
        let half = round2(taxable_amount * (gst_rate_pct / 200.0));
        (half, half, 0.0)
    } else {
        (0.0, 0.0, round2(taxable_amount * (gst_rate_pct / 100.0)))
    };
    let total_amount = round2(taxable_amount + cgst + sgst + igst);
    SampleInvoice {
        id,
        source: "demo",
        channel,
        sender,
        vendor_name,
        vendor_gstin,
        invoice_no,
        day_offset,
        hsn_sac,
        taxable_amount,
        cgst,
        sgst,
        igst,
        total_amount,
        place_of_supply,
        ledger_code,
        cost_center,
        status,
    }
}

fn build_sample_invoices() -> Vec<SampleInvoice> {
    vec![
        // 1. CloudScale India Pvt Ltd (27, 998314 @ 18% -> 9% CGST + 9% SGST) - 8 invoices
        make_inv("sample-rec-001", "watch_dir", "billing@cloudscale.in", "CloudScale India Pvt Ltd", "27AABCA1234A1ZJ", "INV-CS-101", 72, "998314", 18000.0, 18.0, "27", "6110-Cloud-Infra", "CC-ENG", "matched"),
        make_inv("sample-rec-002", "watch_dir", "billing@cloudscale.in", "CloudScale India Pvt Ltd", "27AABCA1234A1ZJ", "INV-CS-102", 62, "998314", 19500.0, 18.0, "27", "6110-Cloud-Infra", "CC-ENG", "matched"),
        make_inv("sample-rec-003", "gmail", "billing@cloudscale.in", "CloudScale India Pvt Ltd", "27AABCA1234A1ZJ", "INV-CS-103", 52, "998314", 21000.0, 18.0, "27", "6110-Cloud-Infra", "CC-ENG", "matched"),
        make_inv("sample-rec-004", "gmail", "billing@cloudscale.in", "CloudScale India Pvt Ltd", "27AABCA1234A1ZJ", "INV-CS-104", 42, "998314", 22500.0, 18.0, "27", "6110-Cloud-Infra", "CC-ENG", "matched"),
        make_inv("sample-rec-005", "watch_dir", "billing@cloudscale.in", "CloudScale India Pvt Ltd", "27AABCA1234A1ZJ", "INV-CS-105", 32, "998314", 20000.0, 18.0, "27", "6110-Cloud-Infra", "CC-ENG", "matched"),
        make_inv("sample-rec-006", "upload", "billing@cloudscale.in", "CloudScale India Pvt Ltd", "27AABCA1234A1ZJ", "INV-CS-106", 22, "998314", 23500.0, 18.0, "27", "6110-Cloud-Infra", "CC-ENG", "matched"),
        make_inv("sample-rec-007", "gmail", "billing@cloudscale.in", "CloudScale India Pvt Ltd", "27AABCA1234A1ZJ", "INV-CS-107", 8, "998314", 21500.0, 18.0, "27", "", "", "raw"),
        // 2. Mehta & Associates LLP (27, 998222 @ 18% -> 9% CGST + 9% SGST) - 6 invoices
        make_inv("sample-rec-008", "watch_dir", "accounts@mehtallp.in", "Mehta & Associates LLP", "27AABCM5678B1ZH", "INV-MA-201", 70, "998222", 15000.0, 18.0, "27", "6210-Audit-Fees", "CC-FIN", "matched"),
        make_inv("sample-rec-009", "watch_dir", "accounts@mehtallp.in", "Mehta & Associates LLP", "27AABCM5678B1ZH", "INV-MA-202", 56, "998222", 18000.0, 18.0, "27", "6210-Audit-Fees", "CC-FIN", "matched"),
        make_inv("sample-rec-010", "gmail", "accounts@mehtallp.in", "Mehta & Associates LLP", "27AABCM5678B1ZH", "INV-MA-203", 41, "998222", 20000.0, 18.0, "27", "6210-Audit-Fees", "CC-FIN", "matched"),
        make_inv("sample-rec-011", "upload", "accounts@mehtallp.in", "Mehta & Associates LLP", "27AABCM5678B1ZH", "INV-MA-204", 28, "998222", 22000.0, 18.0, "27", "6210-Audit-Fees", "CC-FIN", "matched"),
        make_inv("sample-rec-012", "gmail", "accounts@mehtallp.in", "Mehta & Associates LLP", "27AABCM5678B1ZH", "INV-MA-205", 11, "998222", 17500.0, 18.0, "27", "", "", "raw"),
        make_inv("sample-rec-013", "whatsapp", "accounts@mehtallp.in", "Mehta & Associates LLP", "27AABCM5678B1ZH", "INV-MA-206", 5, "998222", 19000.0, 18.0, "27", "", "", "raw"),
        // 3. Godrej Office Solutions (27, 482010 @ 12% -> 6% CGST + 6% SGST) - 6 invoices (incl 1 counter-example 6999-Misc)
        make_inv("sample-rec-014", "watch_dir", "orders@godrejoffice.in", "Godrej Office Solutions", "27AAACG9012C1Z2", "INV-GO-301", 68, "482010", 4500.0, 12.0, "27", "6310-Office-Supplies", "CC-OPS", "matched"),
        make_inv("sample-rec-015", "watch_dir", "orders@godrejoffice.in", "Godrej Office Solutions", "27AAACG9012C1Z2", "INV-GO-302", 54, "482010", 5800.0, 12.0, "27", "6310-Office-Supplies", "CC-OPS", "matched"),
        make_inv("sample-rec-016", "upload", "orders@godrejoffice.in", "Godrej Office Solutions", "27AAACG9012C1Z2", "INV-GO-303", 38, "482010", 7200.0, 12.0, "27", "6310-Office-Supplies", "CC-OPS", "matched"),
        make_inv("sample-rec-017", "watch_dir", "orders@godrejoffice.in", "Godrej Office Solutions", "27AAACG9012C1Z2", "INV-GO-304", 26, "482010", 6400.0, 12.0, "27", "6999-Misc", "CC-OPS", "matched"),
        make_inv("sample-rec-018", "gmail", "orders@godrejoffice.in", "Godrej Office Solutions", "27AAACG9012C1Z2", "INV-GO-305", 10, "482010", 5200.0, 12.0, "27", "", "", "raw"),
        make_inv("sample-rec-019", "upload", "orders@godrejoffice.in", "Godrej Office Solutions", "27AAACG9012C1Z2", "INV-GO-306", 4, "482010", 8000.0, 12.0, "27", "", "", "raw"),
        // 4. SpiceBox Corporate Catering (27, 996311 @ 5% -> 2.5% CGST + 2.5% SGST) - 5 invoices
        make_inv("sample-rec-020", "watch_dir", "catering@spicebox.in", "SpiceBox Corporate Catering", "27AAACS3456D1ZK", "INV-SB-401", 65, "996311", 6000.0, 5.0, "27", "6320-Staff-Welfare", "CC-HR", "matched"),
        make_inv("sample-rec-021", "watch_dir", "catering@spicebox.in", "SpiceBox Corporate Catering", "27AAACS3456D1ZK", "INV-SB-402", 48, "996311", 7800.0, 5.0, "27", "6320-Staff-Welfare", "CC-HR", "matched"),
        make_inv("sample-rec-022", "gmail", "catering@spicebox.in", "SpiceBox Corporate Catering", "27AAACS3456D1ZK", "INV-SB-403", 31, "996311", 9500.0, 5.0, "27", "6320-Staff-Welfare", "CC-HR", "matched"),
        make_inv("sample-rec-023", "whatsapp", "catering@spicebox.in", "SpiceBox Corporate Catering", "27AAACS3456D1ZK", "INV-SB-404", 12, "996311", 8400.0, 5.0, "27", "", "", "raw"),
        make_inv("sample-rec-024", "gmail", "catering@spicebox.in", "SpiceBox Corporate Catering", "27AAACS3456D1ZK", "INV-SB-405", 3, "996311", 11000.0, 5.0, "27", "", "", "raw"),
        // 5. FinServe Advisory Pvt Ltd (27, 998311 @ 18% -> 9% CGST + 9% SGST) - 4 normal + 2 missing HSN at 051, 052
        make_inv("sample-rec-025", "watch_dir", "billing@finserve.in", "FinServe Advisory Pvt Ltd", "27AAACF9753K1Z6", "INV-FS-501", 64, "998311", 25000.0, 18.0, "27", "6220-Consulting", "CC-FIN", "matched"),
        make_inv("sample-rec-026", "watch_dir", "billing@finserve.in", "FinServe Advisory Pvt Ltd", "27AAACF9753K1Z6", "INV-FS-502", 49, "998311", 28000.0, 18.0, "27", "6220-Consulting", "CC-FIN", "matched"),
        make_inv("sample-rec-027", "gmail", "billing@finserve.in", "FinServe Advisory Pvt Ltd", "27AAACF9753K1Z6", "INV-FS-503", 33, "998311", 32000.0, 18.0, "27", "6220-Consulting", "CC-FIN", "matched"),
        make_inv("sample-rec-028", "upload", "billing@finserve.in", "FinServe Advisory Pvt Ltd", "27AAACF9753K1Z6", "INV-FS-504", 19, "998311", 35000.0, 18.0, "27", "6220-Consulting", "CC-FIN", "matched"),
        // 6. Tata Tech Hardware Ltd (29, 847130 @ 18% IGST) - 5 normal + 1 outlier at 056
        make_inv("sample-rec-029", "watch_dir", "invoices@tatatech.co.in", "Tata Tech Hardware Ltd", "29AAACT7890E1ZZ", "INV-TT-601", 66, "847130", 42000.0, 18.0, "29", "1410-IT-Hardware", "CC-ENG", "matched"),
        make_inv("sample-rec-030", "watch_dir", "invoices@tatatech.co.in", "Tata Tech Hardware Ltd", "29AAACT7890E1ZZ", "INV-TT-602", 50, "847130", 44000.0, 18.0, "29", "1410-IT-Hardware", "CC-ENG", "matched"),
        make_inv("sample-rec-031", "gmail", "invoices@tatatech.co.in", "Tata Tech Hardware Ltd", "29AAACT7890E1ZZ", "INV-TT-603", 36, "847130", 46000.0, 18.0, "29", "1410-IT-Hardware", "CC-ENG", "matched"),
        make_inv("sample-rec-032", "upload", "invoices@tatatech.co.in", "Tata Tech Hardware Ltd", "29AAACT7890E1ZZ", "INV-TT-604", 24, "847130", 48000.0, 18.0, "29", "1410-IT-Hardware", "CC-ENG", "matched"),
        make_inv("sample-rec-033", "gmail", "invoices@tatatech.co.in", "Tata Tech Hardware Ltd", "29AAACT7890E1ZZ", "INV-TT-605", 7, "847130", 45000.0, 18.0, "29", "", "", "raw"),
        // 7. BlueDart Express Logistics (29, 996511 @ 5% IGST) - 6 invoices
        make_inv("sample-rec-034", "watch_dir", "ar@bluedart.in", "BlueDart Express Logistics", "29AABCB2345F1ZY", "INV-BL-701", 67, "996511", 7500.0, 5.0, "29", "6410-Freight", "CC-OPS", "matched"),
        make_inv("sample-rec-035", "watch_dir", "ar@bluedart.in", "BlueDart Express Logistics", "29AABCB2345F1ZY", "INV-BL-702", 53, "996511", 8800.0, 5.0, "29", "6410-Freight", "CC-OPS", "matched"),
        make_inv("sample-rec-036", "gmail", "ar@bluedart.in", "BlueDart Express Logistics", "29AABCB2345F1ZY", "INV-BL-703", 37, "996511", 10200.0, 5.0, "29", "6410-Freight", "CC-OPS", "matched"),
        make_inv("sample-rec-037", "upload", "ar@bluedart.in", "BlueDart Express Logistics", "29AABCB2345F1ZY", "INV-BL-704", 21, "996511", 11800.0, 5.0, "29", "6410-Freight", "CC-OPS", "matched"),
        make_inv("sample-rec-038", "gmail", "ar@bluedart.in", "BlueDart Express Logistics", "29AABCB2345F1ZY", "INV-BL-705", 9, "996511", 9400.0, 5.0, "29", "", "", "raw"),
        make_inv("sample-rec-039", "whatsapp", "ar@bluedart.in", "BlueDart Express Logistics", "29AABCB2345F1ZY", "INV-BL-706", 2, "996511", 12000.0, 5.0, "29", "", "", "raw"),
        // 8. Airtel Business Enterprise (07, 851762 @ 18% IGST) - 6 invoices
        make_inv("sample-rec-040", "watch_dir", "enterprise@airtel.in", "Airtel Business Enterprise", "07AAACA6789G1ZG", "INV-AB-801", 69, "851762", 9000.0, 18.0, "07", "6120-Telecom", "CC-IT", "matched"),
        make_inv("sample-rec-041", "watch_dir", "enterprise@airtel.in", "Airtel Business Enterprise", "07AAACA6789G1ZG", "INV-AB-802", 55, "851762", 10500.0, 18.0, "07", "6120-Telecom", "CC-IT", "matched"),
        make_inv("sample-rec-042", "gmail", "enterprise@airtel.in", "Airtel Business Enterprise", "07AAACA6789G1ZG", "INV-AB-803", 39, "851762", 12000.0, 18.0, "07", "6120-Telecom", "CC-IT", "matched"),
        make_inv("sample-rec-043", "upload", "enterprise@airtel.in", "Airtel Business Enterprise", "07AAACA6789G1ZG", "INV-AB-804", 23, "851762", 14000.0, 18.0, "07", "6120-Telecom", "CC-IT", "matched"),
        make_inv("sample-rec-044", "gmail", "enterprise@airtel.in", "Airtel Business Enterprise", "07AAACA6789G1ZG", "INV-AB-805", 13, "851762", 11200.0, 18.0, "07", "", "", "raw"),
        make_inv("sample-rec-045", "upload", "enterprise@airtel.in", "Airtel Business Enterprise", "07AAACA6789G1ZG", "INV-AB-806", 1, "851762", 13400.0, 18.0, "07", "", "", "raw"),
        // 9. Zoho SaaS Technologies (33, 997331 @ 18% IGST) - 5 here + 1 at 057
        make_inv("sample-rec-046", "watch_dir", "billing@zoho.in", "Zoho SaaS Technologies", "33AAACH1357H1ZY", "INV-ZH-901", 74, "997331", 12000.0, 18.0, "33", "6130-Software-Subs", "CC-IT", "matched"),
        make_inv("sample-rec-047", "watch_dir", "billing@zoho.in", "Zoho SaaS Technologies", "33AAACH1357H1ZY", "INV-ZH-902", 58, "997331", 14000.0, 18.0, "33", "6130-Software-Subs", "CC-IT", "matched"),
        make_inv("sample-rec-048", "gmail", "billing@zoho.in", "Zoho SaaS Technologies", "33AAACH1357H1ZY", "INV-ZH-903", 43, "997331", 16000.0, 18.0, "33", "6130-Software-Subs", "CC-IT", "matched"),
        make_inv("sample-rec-049", "upload", "billing@zoho.in", "Zoho SaaS Technologies", "33AAACH1357H1ZY", "INV-ZH-904", 27, "997331", 18000.0, 18.0, "33", "6130-Software-Subs", "CC-IT", "matched"),
        make_inv("sample-rec-050", "gmail", "billing@zoho.in", "Zoho SaaS Technologies", "33AAACH1357H1ZY", "INV-ZH-905", 14, "997331", 13500.0, 18.0, "33", "", "", "raw"),
        // Special cases: 051-052 Missing HSN (FinServe Advisory, state 27)
        make_inv("sample-rec-051", "gmail", "billing@finserve.in", "FinServe Advisory Pvt Ltd", "27AAACF9753K1Z6", "INV-FS-505", 6, "", 27000.0, 0.0, "27", "", "", "raw"),
        make_inv("sample-rec-052", "upload", "billing@finserve.in", "FinServe Advisory Pvt Ltd", "27AAACF9753K1Z6", "INV-FS-506", 4, "", 30000.0, 0.0, "27", "", "", "raw"),
        // Special cases: 053-054 Duplicate invoice pair (BrightSpark Digital Media, state 24)
        make_inv("sample-rec-053", "upload", "accounts@brightspark.in", "BrightSpark Digital Media", "24AAACR2468J1ZC", "INV-BD-204", 18, "998361", 24000.0, 18.0, "24", "6510-Marketing", "CC-MKT", "matched"),
        make_inv("sample-rec-054", "gmail", "accounts@brightspark.in", "BrightSpark Digital Media", "24AAACR2468J1ZC", "INV-BD-204", 15, "998361", 24000.0, 18.0, "24", "", "", "raw"),
        // Special cases: 055 CloudScale outlier (> 2.5x avg & > 50k threshold)
        make_inv("sample-rec-055", "gmail", "billing@cloudscale.in", "CloudScale India Pvt Ltd", "27AABCA1234A1ZJ", "INV-CS-108", 3, "998314", 85000.0, 18.0, "27", "", "", "raw"),
        // Special cases: 056 Tata Tech outlier (> 2.5x avg & > 50k threshold)
        make_inv("sample-rec-056", "upload", "invoices@tatatech.co.in", "Tata Tech Hardware Ltd", "29AAACT7890E1ZZ", "INV-TT-606", 2, "847130", 175000.0, 18.0, "29", "", "", "raw"),
        // Zoho 6th invoice
        make_inv("sample-rec-057", "whatsapp", "billing@zoho.in", "Zoho SaaS Technologies", "33AAACH1357H1ZY", "INV-ZH-906", 5, "997331", 15500.0, 18.0, "33", "", "", "raw"),
        // BrightSpark normal coded invoices (058, 059)
        make_inv("sample-rec-058", "watch_dir", "accounts@brightspark.in", "BrightSpark Digital Media", "24AAACR2468J1ZC", "INV-BD-201", 60, "998361", 22000.0, 18.0, "24", "6510-Marketing", "CC-MKT", "matched"),
        make_inv("sample-rec-059", "watch_dir", "accounts@brightspark.in", "BrightSpark Digital Media", "24AAACR2468J1ZC", "INV-BD-202", 45, "998361", 26000.0, 18.0, "24", "6510-Marketing", "CC-MKT", "matched"),
        // Special case: 060 Invalid GSTIN checksum (last char X != C)
        make_inv("sample-rec-060", "gmail", "accounts@brightspark.in", "BrightSpark Digital Media", "24AAACR2468J1ZX", "INV-BD-205", 1, "998361", 19500.0, 18.0, "24", "", "", "raw"),
    ]
}

fn write_sample_ap_xlsx(path: &Path, invoices: &[SampleInvoice]) -> Result<Vec<u8>, DbError> {
    let today = Utc::now().date_naive();
    let mut wb = Workbook::new();
    let ws = wb.add_worksheet();
    ws.set_name("AP_Register")
        .map_err(|e| DbError::Seed(format!("xlsx set_name failed: {e}")))?;

    let header_fmt = Format::new().set_bold();
    let num_fmt = Format::new().set_num_format("#,##0.00");

    let headers = [
        "Invoice ID",
        "Vendor Name",
        "Vendor GSTIN",
        "Invoice No",
        "Invoice Date",
        "HSN/SAC",
        "Taxable Amount",
        "CGST",
        "SGST",
        "IGST",
        "Total Amount",
        "Place of Supply",
        "Ledger Code",
        "Cost Center",
        "Status",
    ];
    for (col, title) in headers.iter().enumerate() {
        ws.write_string_with_format(0, col as u16, *title, &header_fmt)
            .map_err(|e| DbError::Seed(format!("xlsx write header failed: {e}")))?;
        let width = match col {
            0 | 3 | 4 => 15.0,
            1 => 28.0,
            2 | 12 => 20.0,
            5 | 11 | 13 | 14 => 14.0,
            _ => 15.0,
        };
        ws.set_column_width(col as u16, width)
            .map_err(|e| DbError::Seed(format!("xlsx set width failed: {e}")))?;
    }

    for (idx, inv) in invoices.iter().enumerate() {
        let row = (idx + 1) as u32;
        let inv_date = (today - Duration::days(inv.day_offset))
            .format("%Y-%m-%d")
            .to_string();

        ws.write_string(row, 0, inv.id)
            .map_err(|e| DbError::Seed(e.to_string()))?;
        ws.write_string(row, 1, inv.vendor_name)
            .map_err(|e| DbError::Seed(e.to_string()))?;
        ws.write_string(row, 2, inv.vendor_gstin)
            .map_err(|e| DbError::Seed(e.to_string()))?;
        ws.write_string(row, 3, inv.invoice_no)
            .map_err(|e| DbError::Seed(e.to_string()))?;
        ws.write_string(row, 4, &inv_date)
            .map_err(|e| DbError::Seed(e.to_string()))?;
        ws.write_string(row, 5, inv.hsn_sac)
            .map_err(|e| DbError::Seed(e.to_string()))?;
        ws.write_number_with_format(row, 6, inv.taxable_amount, &num_fmt)
            .map_err(|e| DbError::Seed(e.to_string()))?;
        ws.write_number_with_format(row, 7, inv.cgst, &num_fmt)
            .map_err(|e| DbError::Seed(e.to_string()))?;
        ws.write_number_with_format(row, 8, inv.sgst, &num_fmt)
            .map_err(|e| DbError::Seed(e.to_string()))?;
        ws.write_number_with_format(row, 9, inv.igst, &num_fmt)
            .map_err(|e| DbError::Seed(e.to_string()))?;
        ws.write_number_with_format(row, 10, inv.total_amount, &num_fmt)
            .map_err(|e| DbError::Seed(e.to_string()))?;
        ws.write_string(row, 11, inv.place_of_supply)
            .map_err(|e| DbError::Seed(e.to_string()))?;
        ws.write_string(row, 12, inv.ledger_code)
            .map_err(|e| DbError::Seed(e.to_string()))?;
        ws.write_string(row, 13, inv.cost_center)
            .map_err(|e| DbError::Seed(e.to_string()))?;
        ws.write_string(row, 14, inv.status)
            .map_err(|e| DbError::Seed(e.to_string()))?;
    }

    wb.save(path)
        .map_err(|e| DbError::Seed(format!("xlsx save failed: {e}")))?;
    Ok(std::fs::read(path)?)
}

pub fn seed_sample_company(db: &Db, watch_dir: &Path) -> Result<SeedSummary, String> {
    seed_sample_company_inner(db, watch_dir).map_err(|e| e.to_string())
}

fn seed_sample_company_inner(db: &Db, watch_dir: &Path) -> Result<SeedSummary, DbError> {
    std::fs::create_dir_all(watch_dir)?;
    let invoices = build_sample_invoices();
    let xlsx_path = watch_dir.join("sample_ap_ledger.xlsx");

    let file_bytes = if xlsx_path.exists() {
        std::fs::read(&xlsx_path)?
    } else {
        write_sample_ap_xlsx(&xlsx_path, &invoices)?
    };
    let sha256_hex = hex::encode(Sha256::digest(&file_bytes));
    let xlsx_path_str = xlsx_path.to_string_lossy().to_string();

    db.exec_sync(move |conn| {
        let tx = conn.transaction()?;

        let existing_count: i64 = tx.query_row(
            "SELECT COUNT(*) FROM records WHERE id LIKE 'sample-rec-%'",
            [],
            |r| r.get(0),
        )?;

        if existing_count >= 60 {
            tx.execute(
                "UPDATE ingested_files SET sha256 = ?1, path = ?2 WHERE id = 'sample-file-ap-ledger'",
                params![sha256_hex, xlsx_path_str],
            )?;
            tx.commit()?;
            return Ok(SeedSummary {
                already_seeded: true,
                records_seeded: 0,
                corrections_seeded: 0,
                gstr2b_seeded: 0,
                rules_seeded: 0,
                watch_file_path: xlsx_path_str,
            });
        }

        let now = Utc::now().to_rfc3339();
        let today = Utc::now().date_naive();

        tx.execute(
            "INSERT OR IGNORE INTO ingested_files
             (id, path, filename, source, sha256, file_type, status, record_count, ingested_at, meta_json)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
            params![
                "sample-file-ap-ledger",
                xlsx_path_str,
                "sample_ap_ledger.xlsx",
                "demo",
                sha256_hex,
                "xlsx",
                "ingested",
                invoices.len() as i64,
                now,
                serde_json::json!({ "sheet": "AP_Register", "seeded": true }).to_string(),
            ],
        )?;

        tx.execute(
            "INSERT OR IGNORE INTO format_profiles
             (id, profile_name, source_type, sheet_name, columns_json, date_format, currency_format, sample_file_id, confidence, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
            params![
                "sample-fmt-ap-xlsx",
                "Sample Company AP Register",
                "xlsx",
                "AP_Register",
                serde_json::json!([
                    "Invoice ID", "Vendor Name", "Vendor GSTIN", "Invoice No", "Invoice Date",
                    "HSN/SAC", "Taxable Amount", "CGST", "SGST", "IGST", "Total Amount",
                    "Place of Supply", "Ledger Code", "Cost Center", "Status"
                ]).to_string(),
                "YYYY-MM-DD",
                "#,##0.00",
                "sample-file-ap-ledger",
                0.98_f64,
                now,
            ],
        )?;

        let mut records_seeded = 0usize;
        for inv in &invoices {
            let inv_date = (today - Duration::days(inv.day_offset))
                .format("%Y-%m-%d")
                .to_string();
            let raw_json = serde_json::json!({
                "vendor_name": inv.vendor_name,
                "vendor_gstin": inv.vendor_gstin,
                "invoice_no": inv.invoice_no,
                "invoice_date": inv_date,
                "hsn_sac": inv.hsn_sac,
                "taxable_amount": inv.taxable_amount,
                "cgst": inv.cgst,
                "sgst": inv.sgst,
                "igst": inv.igst,
                "total_amount": inv.total_amount,
                "place_of_supply": inv.place_of_supply,
                "channel": inv.channel,
            })
            .to_string();

            records_seeded += tx.execute(
                "INSERT OR IGNORE INTO records
                 (id, file_id, source, channel, sender, file_hash, record_type, vendor_name, vendor_gstin,
                  invoice_no, invoice_date, hsn_sac, taxable_amount, cgst, sgst, igst, total_amount,
                  place_of_supply, ledger_code, cost_center, status, raw_json, ingested_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'invoice', ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22)",
                params![
                    inv.id,
                    "sample-file-ap-ledger",
                    inv.source,
                    inv.channel,
                    inv.sender,
                    sha256_hex,
                    inv.vendor_name,
                    inv.vendor_gstin,
                    inv.invoice_no,
                    inv_date,
                    inv.hsn_sac,
                    inv.taxable_amount,
                    inv.cgst,
                    inv.sgst,
                    inv.igst,
                    inv.total_amount,
                    inv.place_of_supply,
                    inv.ledger_code,
                    inv.cost_center,
                    inv.status,
                    raw_json,
                    now,
                ],
            )?;
        }

        // 53 GSTR-2B entries: omit 024, 039, 045, 051, 052, 054, 060 -> 53 rows
        let omitted_from_2b = [
            "sample-rec-024",
            "sample-rec-039",
            "sample-rec-045",
            "sample-rec-051",
            "sample-rec-052",
            "sample-rec-054",
            "sample-rec-060",
        ];
        let mut gstr2b_seeded = 0usize;
        let mut idx_2b = 0usize;
        for inv in &invoices {
            if omitted_from_2b.contains(&inv.id) {
                continue;
            }
            idx_2b += 1;
            let entry_id = format!("sample-2b-{idx_2b:03}");
            let inv_date_obj = today - Duration::days(inv.day_offset);
            let inv_date = inv_date_obj.format("%Y-%m-%d").to_string();
            let period = inv_date_obj.format("%Y-%m").to_string();

            let mut supplier_gstin = inv.vendor_gstin.to_string();
            let mut taxable = inv.taxable_amount;
            let cgst = inv.cgst;
            let sgst = inv.sgst;
            let mut igst = inv.igst;

            // 3 amount/tax mismatches & 1 GSTIN mismatch
            match entry_id.as_str() {
                "sample-2b-010" => {
                    taxable = round2(taxable + 1200.0);
                }
                "sample-2b-022" => {
                    taxable = round2(taxable + 800.0);
                }
                "sample-2b-035" => {
                    igst = round2((igst - 540.0).max(0.0));
                }
                "sample-2b-044" => {
                    // Intentional GSTIN discrepancy vs Zoho SaaS Technologies (sample-rec-047: 33AAACH1357H1ZY)
                    supplier_gstin = "33AAACH1357H2ZX".to_string();
                }
                _ => {}
            }
            let total = round2(taxable + cgst + sgst + igst);

            gstr2b_seeded += tx.execute(
                "INSERT OR IGNORE INTO gstr2b_entries
                 (id, period, supplier_gstin, supplier_name, invoice_no, invoice_date,
                  taxable_amount, cgst, sgst, igst, total_amount, matched_record_id, match_status, imported_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, NULL, 'unmatched', ?12)",
                params![
                    entry_id,
                    period,
                    supplier_gstin,
                    inv.vendor_name,
                    inv.invoice_no,
                    inv_date,
                    taxable,
                    cgst,
                    sgst,
                    igst,
                    total,
                    now,
                ],
            )?;
        }

        // 3 initial baseline approved rules
        let baseline_rules = [
            (
                "sample-rule-001",
                "CloudScale India Pvt Ltd",
                "Cloud infrastructure & SaaS",
                "6110-Cloud-Infra",
                "CC-ENG",
                "998314",
                0.96_f64,
                6_i64,
                serde_json::json!(["sample-rec-001", "sample-rec-002", "sample-rec-003", "sample-rec-004", "sample-rec-005", "sample-rec-006"]).to_string(),
            ),
            (
                "sample-rule-002",
                "Mehta & Associates LLP",
                "Statutory audit & tax advisory",
                "6210-Audit-Fees",
                "CC-FIN",
                "998222",
                0.94_f64,
                4_i64,
                serde_json::json!(["sample-rec-008", "sample-rec-009", "sample-rec-010", "sample-rec-011"]).to_string(),
            ),
            (
                "sample-rule-003",
                "Tata Tech Hardware Ltd",
                "Laptops & engineering hardware",
                "1410-IT-Hardware",
                "CC-ENG",
                "847130",
                0.95_f64,
                4_i64,
                serde_json::json!(["sample-rec-029", "sample-rec-030", "sample-rec-031", "sample-rec-032"]).to_string(),
            ),
        ];

        let mut rules_seeded = 0usize;
        for (id, vendor, desc, ledger, cc, hsn, conf, ev_count, ev_ids) in baseline_rules {
            rules_seeded += tx.execute(
                "INSERT OR IGNORE INTO rules
                 (id, vendor_pattern, description_pattern, ledger_code, cost_center, hsn_sac,
                  confidence, evidence_count, counter_example_count, evidence_ids_json,
                  counter_example_ids_json, version, status, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 0, ?9, '[]', 1, 'approved', ?10)",
                params![id, vendor, desc, ledger, cc, hsn, conf, ev_count, ev_ids, now],
            )?;
        }

        // 4 historical human corrections
        let corrections = [
            (
                "sample-corr-001",
                "sample-rec-034",
                serde_json::json!({ "ledger_code": "6310-Office-Supplies", "cost_center": "CC-OPS", "hsn_sac": "996511" }).to_string(),
                serde_json::json!({ "ledger_code": "6410-Freight", "cost_center": "CC-OPS", "hsn_sac": "996511" }).to_string(),
                "lead",
                "BlueDart courier bills belong in 6410-Freight, not Office Supplies",
            ),
            (
                "sample-corr-002",
                "sample-rec-020",
                serde_json::json!({ "ledger_code": "6310-Office-Supplies", "cost_center": "CC-HR", "hsn_sac": "996311" }).to_string(),
                serde_json::json!({ "ledger_code": "6320-Staff-Welfare", "cost_center": "CC-HR", "hsn_sac": "996311" }).to_string(),
                "lead",
                "SpiceBox catering expenses map to 6320-Staff-Welfare",
            ),
            (
                "sample-corr-003",
                "sample-rec-017",
                serde_json::json!({ "ledger_code": "6999-Misc", "cost_center": "CC-OPS", "hsn_sac": "482010" }).to_string(),
                serde_json::json!({ "ledger_code": "6310-Office-Supplies", "cost_center": "CC-OPS", "hsn_sac": "482010" }).to_string(),
                "lead",
                "Reclassify legacy 6999-Misc stationery entry to 6310-Office-Supplies",
            ),
            (
                "sample-corr-004",
                "sample-rec-058",
                serde_json::json!({ "ledger_code": "6220-Consulting", "cost_center": "CC-MKT", "hsn_sac": "998361" }).to_string(),
                serde_json::json!({ "ledger_code": "6510-Marketing", "cost_center": "CC-MKT", "hsn_sac": "998361" }).to_string(),
                "operator",
                "BrightSpark Digital Media campaigns belong under 6510-Marketing",
            ),
        ];

        let mut corrections_seeded = 0usize;
        for (id, rec_id, orig, corr, actor, comment) in corrections {
            corrections_seeded += tx.execute(
                "INSERT OR IGNORE INTO corrections
                 (id, record_id, rule_id, original_json, corrected_json, actor, comment, created_at)
                 VALUES (?1, ?2, NULL, ?3, ?4, ?5, ?6, ?7)",
                params![id, rec_id, orig, corr, actor, comment, now],
            )?;
        }

        tx.commit()?;
        Ok(SeedSummary {
            already_seeded: false,
            records_seeded,
            corrections_seeded,
            gstr2b_seeded,
            rules_seeded,
            watch_file_path: xlsx_path_str,
        })
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use calamine::{open_workbook_auto, Reader};
    use std::collections::{HashMap, HashSet};
    use tempfile::tempdir;

    fn is_valid_gstin_mod36(gstin: &str) -> bool {
        if gstin.len() != 15 || !gstin.is_ascii() {
            return false;
        }
        const ALPHABET: &[u8; 36] = b"0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ";
        let bytes = gstin.as_bytes();
        let mut sum: usize = 0;
        for (i, &ch) in bytes[..14].iter().enumerate() {
            let Some(val) = ALPHABET.iter().position(|&c| c == ch) else {
                return false;
            };
            let factor = if i % 2 == 0 { 1 } else { 2 };
            let prod = val * factor;
            sum += (prod / 36) + (prod % 36);
        }
        let check = (36 - (sum % 36)) % 36;
        bytes[14] == ALPHABET[check]
    }

    #[test]
    fn test_seed_sample_company_creates_60_records_and_xlsx() {
        let db = Db::open_in_memory().unwrap();
        let dir = tempdir().unwrap();

        let summary = seed_sample_company(&db, dir.path()).expect("seed sample company");
        assert!(!summary.already_seeded);
        assert_eq!(summary.records_seeded, 60);
        assert_eq!(summary.corrections_seeded, 4);
        assert_eq!(summary.gstr2b_seeded, 53);
        assert_eq!(summary.rules_seeded, 3);

        db.with_conn_sync(|conn| {
            let total: i64 = conn.query_row("SELECT COUNT(*) FROM records", [], |r| r.get(0))?;
            assert_eq!(total, 60);

            let intra: i64 = conn.query_row(
                "SELECT COUNT(*) FROM records WHERE place_of_supply = '27'",
                [],
                |r| r.get(0),
            )?;
            let inter: i64 = conn.query_row(
                "SELECT COUNT(*) FROM records WHERE place_of_supply != '27'",
                [],
                |r| r.get(0),
            )?;
            assert_eq!(intra, 31);
            assert_eq!(inter, 29);

            let missing_hsn: i64 = conn.query_row(
                "SELECT COUNT(*) FROM records WHERE TRIM(hsn_sac) = ''",
                [],
                |r| r.get(0),
            )?;
            assert_eq!(missing_hsn, 2);

            let mut stmt = conn.prepare(
                "SELECT id, vendor_name, vendor_gstin, invoice_no, taxable_amount, cgst, sgst, igst, place_of_supply
                 FROM records",
            )?;
            let rows = stmt
                .query_map([], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2)?,
                        r.get::<_, String>(3)?,
                        r.get::<_, f64>(4)?,
                        r.get::<_, f64>(5)?,
                        r.get::<_, f64>(6)?,
                        r.get::<_, f64>(7)?,
                        r.get::<_, String>(8)?,
                    ))
                })?
                .collect::<Result<Vec<_>, _>>()?;

            // Duplicate invoice check
            let mut seen_keys = HashSet::new();
            let mut duplicate_count = 0usize;
            let mut invalid_gstin_ids = Vec::new();
            let mut vendor_amounts: HashMap<String, Vec<(String, f64)>> = HashMap::new();

            for (id, vendor, gstin, inv_no, taxable, cgst, sgst, igst, pos) in &rows {
                if !seen_keys.insert((gstin.clone(), inv_no.clone())) {
                    duplicate_count += 1;
                }
                if !is_valid_gstin_mod36(gstin) {
                    invalid_gstin_ids.push(id.clone());
                }
                if *cgst + *sgst + *igst > 0.0 {
                    if pos == "27" {
                        assert!(*cgst > 0.0 && *sgst > 0.0 && *igst == 0.0);
                    } else {
                        assert!(*igst > 0.0 && *cgst == 0.0 && *sgst == 0.0);
                    }
                }
                vendor_amounts
                    .entry(vendor.clone())
                    .or_default()
                    .push((id.clone(), *taxable));
            }
            assert_eq!(duplicate_count, 1);
            assert_eq!(invalid_gstin_ids, vec!["sample-rec-060".to_string()]);

            // Verify >= 2 outlier invoices (> 2.5x vendor average)
            let mut outlier_ids = Vec::new();
            for (_vendor, entries) in vendor_amounts {
                let avg = entries.iter().map(|(_, amt)| *amt).sum::<f64>() / entries.len() as f64;
                for (id, amt) in entries {
                    if amt > avg * 2.5 {
                        outlier_ids.push(id);
                    }
                }
            }
            outlier_ids.sort();
            assert_eq!(
                outlier_ids,
                vec!["sample-rec-055".to_string(), "sample-rec-056".to_string()]
            );

            let corr_count: i64 =
                conn.query_row("SELECT COUNT(*) FROM corrections", [], |r| r.get(0))?;
            assert!(corr_count >= 4);

            let g2b_count: i64 =
                conn.query_row("SELECT COUNT(*) FROM gstr2b_entries", [], |r| r.get(0))?;
            assert!(g2b_count >= 50);

            let (g2b_vendor, g2b_inv, g2b_gstin): (String, String, String) = conn.query_row(
                "SELECT supplier_name, invoice_no, supplier_gstin FROM gstr2b_entries WHERE id = 'sample-2b-044'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )?;
            assert_eq!(g2b_vendor, "Zoho SaaS Technologies");
            assert_eq!(g2b_inv, "INV-ZH-902");
            assert_eq!(g2b_gstin, "33AAACH1357H2ZX");
            assert!(is_valid_gstin_mod36(&g2b_gstin));
            Ok(())
        })
        .unwrap();

        // Open generated Excel file with calamine
        let xlsx_path = dir.path().join("sample_ap_ledger.xlsx");
        let mut workbook = open_workbook_auto(&xlsx_path).expect("open sample_ap_ledger.xlsx");
        let range = workbook
            .worksheet_range("AP_Register")
            .expect("AP_Register sheet present");
        assert_eq!(range.height(), 61); // 1 header + 60 data rows
        assert_eq!(range.width(), 15);
    }

    #[test]
    fn test_seed_sample_company_idempotent_and_hash_consistent() {
        let db = Db::open_in_memory().unwrap();
        let dir = tempdir().unwrap();

        let first = seed_sample_company(&db, dir.path()).unwrap();
        assert!(!first.already_seeded);
        assert_eq!(first.records_seeded, 60);

        let second = seed_sample_company(&db, dir.path()).unwrap();
        assert!(second.already_seeded);
        assert_eq!(second.records_seeded, 0);

        let xlsx_bytes = std::fs::read(dir.path().join("sample_ap_ledger.xlsx")).unwrap();
        let disk_hash = hex::encode(Sha256::digest(&xlsx_bytes));

        db.with_conn_sync(|conn| {
            let total: i64 = conn.query_row("SELECT COUNT(*) FROM records", [], |r| r.get(0))?;
            assert_eq!(total, 60);
            let db_hash: String = conn.query_row(
                "SELECT sha256 FROM ingested_files WHERE id = 'sample-file-ap-ledger'",
                [],
                |r| r.get(0),
            )?;
            assert_eq!(db_hash, disk_hash);
            Ok(())
        })
        .unwrap();
    }
}
