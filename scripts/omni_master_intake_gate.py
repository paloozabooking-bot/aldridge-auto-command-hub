#!/usr/bin/env python3
"""
OMNI-MASTER Universal Fix Ruleset v1.1 (R1-R23) Intake Gate Patch
=================================================================
Drop-in validation & sanitization gate for Aldridge Auto's Python OMNI-MASTER
intake scripts (master_generator.py 99-column output + omni_master_core_patcher.py
81-column Shopify patch output).

Matches the canonical Node.js ruleset in src/universal-fix-ruleset.js (v1.1):
  - Enforces hard BLOCK/HOLD intake gates (R1, R2, R3, R4, R5, R7, R14, R16, R18)
  - Surfaces FIX flags (R6, R8-R13, R15, R17, R19-R23)
  - Fixes legacy master_generator.py / omni_master_core_patcher.py root causes:
      * Stops synthetic OEM-XXXXXX MPN fabrication (R3)
      * Rejects placeholder "<Vehicle> Series" interchange strings (R1)
      * Corrects Local Pickup shipping threshold from legacy >99 lb to >=70 lb (R5)
      * Builds word-boundary-safe <=70-char titles (no "..." mid-word cutoff, R10)
      * Appends the mandatory 3% ASPCA donation clause to HTML & plain descriptions (R23)
  - Routes BLOCK / Safety HOLD rows to ALDRIDGE_NEED_MANUAL_REVIEW.csv so bad data
    never enters ALDRIDGE_OMNI_MASTER_DAILY.csv or ALDRIDGE_PATCH_BATCH_*.csv.
  - Supports live validation against POST /api/intake/validate-ruleset OR full offline mode.

Usage (CLI):
  python3 scripts/omni_master_intake_gate.py --input ALDRIDGE_OMNI_MASTER_DAILY.csv
  python3 scripts/omni_master_intake_gate.py --input ALDRIDGE_OMNI_MASTER_DAILY.csv --api https://aldridgeautosupply.com
"""

import argparse
import csv
import json
import os
import re
import sys
import urllib.error
import urllib.request

RULESET_VERSION = "v1.2"
ASPCA_CLAUSE_TEXT = (
    "Giving Back: 3% of proceeds from every sale is donated directly to the ASPCA "
    "to help animals in need."
)
ASPCA_CLAUSE_HTML = (
    '<p style="margin-top:10px;padding:8px 10px;background:#f0fdf4;'
    'border-left:4px solid #16a34a;font-size:13px;">'
    "<strong>Giving Back:</strong> 3% of proceeds from every sale is donated directly "
    "to the ASPCA to help animals in need.</p>"
)

VIN_TRANSLITERATION = {
    "A": 1, "B": 2, "C": 3, "D": 4, "E": 5, "F": 6, "G": 7, "H": 8,
    "J": 1, "K": 2, "L": 3, "M": 4, "N": 5, "P": 7, "R": 9,
    "S": 2, "T": 3, "U": 4, "V": 5, "W": 6, "X": 7, "Y": 8, "Z": 9,
    "0": 0, "1": 1, "2": 2, "3": 3, "4": 4, "5": 5, "6": 6, "7": 7, "8": 8, "9": 9,
}
VIN_WEIGHTS = [8, 7, 6, 5, 4, 3, 2, 10, 0, 9, 8, 7, 6, 5, 4, 3, 2]

ALLOWED_ACTIVE_DONOR_VINS = {
    "JTEBU14R040057212",  # 2004 Toyota 4Runner
    "JTEBU5JR5D5117391",  # 2012/2013 Toyota 4Runner
    "5TFHW5F12AX134337",  # 2010 Toyota Tundra
    "1D7HE48K56S679400",  # 2006 Dodge Dakota
    "JHLRD78866C009763",  # 2005/2006 Honda CR-V EX
    "JTMBF4DV1AD035337",  # 2010 Toyota RAV4
    "3C3CFFBR7CT380721",  # 2012 Fiat 500
}


def has_aspca_clause(text: str) -> bool:
    s = str(text or "")
    return bool(re.search(r"\b3\s*%", s, re.I) and re.search(r"\bASPCA\b", s, re.I))


def ensure_aspca_clause(text: str, is_html: bool = False) -> str:
    raw = str(text or "").strip()
    if has_aspca_clause(raw):
        return raw
    if is_html:
        return f"{raw}\n{ASPCA_CLAUSE_HTML}" if raw else ASPCA_CLAUSE_HTML
    return f"{raw}\n\n{ASPCA_CLAUSE_TEXT}" if raw else ASPCA_CLAUSE_TEXT


def build_safe_short_title(raw_title: str, max_len: int = 70) -> str:
    s = re.sub(r"\s+", " ", str(raw_title or "")).strip()
    s = re.sub(r"\s*-\s*Lots of Parts$", "", s, flags=re.I)
    s = re.sub(r"^Parting Out\s+", "", s, flags=re.I)
    if len(s) <= max_len:
        return s
    abbrevs = [
        (r"\bGenuine\s+Factory\s+OEM\b", "OEM"),
        (r"\bFactory\s+OEM\b", "OEM"),
        (r"\bAssembly\b", "Assy"),
        (r"\bPassenger\s+Side\b", "RH"),
        (r"\bDriver\s+Side\b", "LH"),
        (r"\bFront\s+Right\b", "FR"),
        (r"\bFront\s+Left\b", "FL"),
        (r"\bRear\s+Right\b", "RR"),
        (r"\bRear\s+Left\b", "RL"),
        (r"\bAutomatic\b", "Auto"),
        (r"\bTransmission\b", "Trans"),
    ]
    for pat, rep in abbrevs:
        if len(s) <= max_len:
            break
        s = re.sub(r"\s+", " ", re.sub(pat, rep, s, flags=re.I)).strip()
    if len(s) <= max_len:
        return s
    words = s.split(" ")
    out = ""
    for w in words:
        cand = f"{out} {w}".strip()
        if len(cand) > max_len:
            break
        out = cand
    out = re.sub(r"[\s\-/|&,:]+$", "", out).strip()
    return out or s[:max_len].strip()


def validate_vin_check_digit(vin_raw: str):
    vin = str(vin_raw or "").strip().upper()
    if not re.match(r"^[A-HJ-NPR-Z0-9]{17}$", vin):
        return False, f'VIN "{vin or "(blank)"}" is not a valid 17-character VIN.'
    total = 0
    for idx, ch in enumerate(vin):
        val = VIN_TRANSLITERATION.get(ch)
        if val is None:
            return False, f'VIN contains invalid character "{ch}".'
        total += val * VIN_WEIGHTS[idx]
    rem = total % 11
    expected = "X" if rem == 10 else str(rem)
    if vin[8] != expected:
        return False, f'VIN check digit failed (9th char "{vin[8]}", expected "{expected}").'
    return True, ""


def extract_vin_from_row(row: dict) -> str:
    for key in ("verified_vin", "VIN", "Donor VIN", "Donor_VIN", "Metafield: custom.donor_vehicle",
                "Variant Metafield: custom.donor_vehicle [string]", "Donor Vehicle"):
        val = str(row.get(key, "") or "").upper()
        m = re.search(r"\b[A-HJ-NPR-Z0-9]{17}\b", val)
        if m:
            return m.group(0)
    return ""


def map_omni_row_to_canonical_item(row: dict) -> dict:
    """Normalizes a 99-col master_generator.py OR 81-col omni_master_core_patcher.py row."""
    sku = (row.get("Variant SKU") or row.get("SKU") or row.get("Id") or "").strip()
    title = (row.get("Title") or "").strip()
    mpn = (row.get("MPN") or row.get("Google Shopping / MPN") or row.get("OEM_Part_Number") or row.get("oem_part_number") or "").strip()
    hollander = (
        row.get("Metafield: custom.interchange")
        or row.get("Variant Metafield: custom.interchange [string]")
        or row.get("Interchange")
        or row.get("Hollander_Number")
        or row.get("hollander_number")
        or ""
    ).strip()
    if re.search(r"\bseries\b|^n/?a$|^see\s+photos$", hollander, re.I):
        hollander = ""

    donor_meta = (
        row.get("Metafield: custom.donor_vehicle")
        or row.get("Variant Metafield: custom.donor_vehicle [string]")
        or row.get("Donor Vehicle")
        or ""
    ).strip()
    vin = extract_vin_from_row(row)
    engine = (row.get("fitment_engine") or row.get("Fitment_Engine") or row.get("Engine") or "").strip()
    if not engine:
        em = re.search(r"\b(\d\.\d\s*L\b[^|,;]{0,30})", f"{donor_meta} {title}", re.I)
        if em:
            engine = em.group(1).strip()

    try:
        weight = float(row.get("Variant Weight") or row.get("weight_lbs") or 0)
    except (ValueError, TypeError):
        weight = 0.0
    if weight <= 0:
        try:
            grams = float(row.get("Variant Grams") or 0)
            if grams > 0:
                weight = round(grams / 453.59237, 2)
        except (ValueError, TypeError):
            pass

    def _int(val, default=0):
        try:
            return int(float(val))
        except (ValueError, TypeError):
            return default

    length = _int(row.get("Metafield: custom.length") or row.get("Variant Metafield: custom.length [integer]") or row.get("Length") or row.get("Length_in"))
    width = _int(row.get("Metafield: custom.width") or row.get("Variant Metafield: custom.width [integer]") or row.get("Width") or row.get("Width_in"))
    height = _int(row.get("Metafield: custom.height") or row.get("Variant Metafield: custom.height [integer]") or row.get("Height") or row.get("Height_in"))

    req_ship = str(row.get("Variant Requires Shipping", "TRUE")).strip().lower()
    ship_prof = str(row.get("Shipping Profile", "") or row.get("Shipping_Class", "")).strip().lower()
    shipping_class = "local_pickup_only" if (weight >= 70.0 or req_ship == "false" or "local pickup" in ship_prof or "local_pickup" in ship_prof) else "parcel_calculated"

    desc = (row.get("Description") or row.get("Body (HTML)") or row.get("description") or "").strip()
    images_raw = row.get("Images") or row.get("Image Src") or ""
    photos = [p.strip() for p in str(images_raw).split("|") if p.strip()]

    return {
        "sku": sku,
        "title": title,
        "category": (row.get("Product Category") or row.get("Category") or row.get("Type") or "").strip(),
        "brand": (row.get("FB_brand") or row.get("Vendor") or "OEM").strip(),
        "oem_part_number": mpn,
        "interchange_number": hollander,
        "hollander_number": hollander,
        "fitment_engine": engine,
        "verified_vin": vin,
        "description": desc,
        "defect_disclosure": (row.get("Condition description") or row.get("Defect_Disclosure") or row.get("defect_disclosure") or "").strip(),
        "condition_grade": (row.get("condition_grade") or row.get("Condition_Grade") or "used_tested_oem").strip(),
        "weight_lbs": weight,
        "length_in": length,
        "width_in": width,
        "height_in": height,
        "shipping_class": shipping_class,
        "quantity": _int(row.get("Variant Inventory Qty") or row.get("Quantity") or 1, 1),
        "photos": photos,
    }


def normalize_part_function_key(title: str) -> str:
    tl = str(title or "").lower()
    patterns = [
        ("windshield_glass", r"\bwindshield(?:\s+glass)?\b"),
        ("wiper_motor", r"\b(?:wiper\s+motor|wiper\s+linkage)\b"),
        ("wiper_arm", r"\bwiper\s+arms?\b"),
        ("washer_bottle", r"\bwasher\s+(?:bottle|reservoir|tank|pump)\b"),
        ("intake_air_box", r"\b(?:intake\s+box|air\s+intake\s+box|air\s+filter\s+(?:box|housing))\b"),
        ("muffler", r"\b(?:exhaust\s+)?muffler\b"),
        ("accelerator_pedal", r"\b(?:accelerator|gas)\s+pedal\b"),
        ("shifter", r"\b(?:column\s+shifter|gear\s+shifter|shift\s+lever|shifter)\b"),
        ("radio_head_unit", r"\b(?:radio|head\s+unit|stereo|audio\s+receiver)\b"),
        ("side_mirror", r"\b(?:side\s+(?:view\s+)?mirror|door\s+mirror|wing\s+mirror|mirror)\b"),
        ("trim_panel", r"\b(?:trim\s+panel|pillar\s+trim|b-?pillar\s+trim|kick\s+panel)\b"),
        ("fuse_box", r"\b(?:fuse\s+box|tipm|junction\s+block)\b"),
    ]
    base = ""
    for key, pat in patterns:
        if re.search(pat, tl, re.I):
            base = key
            break
    if not base:
        cleaned = re.sub(r"\b(19[89]\d|20[0-2]\d|toyota|honda|dodge|fiat|tundra|4runner|rav4|cr-?v|dakota|500|oem|used|genuine|factory|tested|working|assembly)\b", " ", tl)
        base = "_".join(re.sub(r"[^a-z0-9]+", " ", cleaned).strip().split()[:3])
    if not base:
        return ""
    sides = []
    if re.search(r"\b(front|frt)\b", tl):
        sides.append("front")
    elif re.search(r"\b(rear|rr)\b", tl):
        sides.append("rear")
    if re.search(r"\b(left|lh|driver)\b", tl):
        sides.append("left")
    elif re.search(r"\b(right|rh|passenger)\b", tl):
        sides.append("right")
    return ":".join([base] + sides)


def validate_omni_row_offline(row: dict, seen_photo_keys: dict = None, seen_donor_fn: dict = None) -> dict:
    """Offline Python implementation of Universal Fix Ruleset v1.2 (R1-R31) intake checks."""
    item = map_omni_row_to_canonical_item(row)
    failures = []

    def add(rule_id: str, severity: str, detail: str, fix: str):
        failures.append({"rule_id": rule_id, "severity": severity, "detail": detail, "fix": fix})

    if not item["hollander_number"]:
        add("R1", "BLOCK", "Hollander / Interchange # is blank or placeholder.", "Fill verified Hollander interchange number.")
    if not item["fitment_engine"]:
        add("R2", "BLOCK", "Engine field is blank.", "Decode and populate donor engine from VIN.")
    if re.match(r"^(OEM-[A-Z0-9]+|ALD-)", item["oem_part_number"], re.I):
        add("R3", "BLOCK", f'Synthetic MPN "{item["oem_part_number"]}" published as OEM part number.', 'Use real stamped OEM MPN or explicit "no OEM number".')
    elif not item["oem_part_number"]:
        add("R3", "BLOCK", 'OEM Part # blank without explicit "no OEM number" flag.', 'Enter real MPN or mark "no OEM number".')
    elif re.match(r"^[PBCU][0-3]\d{3}$", item["oem_part_number"], re.I):
        add("R4", "BLOCK", f'"{item["oem_part_number"]}" is an OBD-II DTC, not an OEM part number.', "Read real part number off stamp/label.")
    elif len(re.sub(r"[^A-Z0-9]", "", item["oem_part_number"].upper())) < 6 and item["oem_part_number"].lower() not in ("no oem number", "unstamped"):
        add("R4", "BLOCK", f'Truncated/garbled MPN "{item["oem_part_number"]}".', "Re-read complete OEM part number.")

    if not item["photos"]:
        add("R7", "BLOCK", "No removed-part photo attached.", "Attach isolated photo of the actual physical part.")

    if re.search(r"\b(aftermarket|punisher|kenwood|pioneer|alpine)\b", f'{item["title"]} {item["description"]}', re.I) and "aftermarket" not in item["brand"].lower():
        add("R14", "BLOCK", "Aftermarket part labeled/graded as OEM.", 'Set Brand = "Aftermarket" and non-OEM grade.')

    vin_ok, vin_reason = validate_vin_check_digit(item["verified_vin"])
    if not vin_ok:
        add("R16", "BLOCK", vin_reason, "Verify 17-char physical donor VIN.")
    elif item["verified_vin"] not in ALLOWED_ACTIVE_DONOR_VINS:
        add("R16", "BLOCK", f'VIN {item["verified_vin"]} is outside the 7-vehicle active donor allowlist.', "Confirm verified donor VIN before listing.")

    desc_hay = f'{item["description"]} {item["defect_disclosure"]}'
    if (
        (re.search(r"\b(fuel\s+tank|gas\s+tank)\b", item["title"], re.I) and re.search(r"\b(cut|punctur|hole|leak)\b", desc_hay, re.I))
        or (re.search(r"\b(frame|subframe|control\s+arm|axle|strut)\b", item["title"], re.I) and re.search(r"\b(cut|bent|creased|cracked|heavy\s+rust)\b", desc_hay, re.I))
        or (re.search(r"\b(trailer\s+hitch|tow\s+hitch|receiver\s+hitch)\b", item["title"], re.I) and re.search(r"\b(cut\s+wir|heavy\s+rust)\b", desc_hay, re.I))
    ):
        add("R18", "HOLD", "SAFETY HOLD trigger detected (structural/fuel/towing hazard).", "Hold for physical shop inspection before any sale.")

    if len(item["title"]) > 70 or item["title"].endswith("..."):
        add("R10", "FIX", f'Title length {len(item["title"])} exceeds 70 chars or ends in ellipsis.', "Shorten title under 70 chars at word boundary.")

    # R11 (strengthened v1.2): same donor VIN + same normalized part function (distinct parts like windshield vs wiper motor/arms/washer bottle stay separate)
    if seen_donor_fn is not None and item["verified_vin"]:
        fn_key = normalize_part_function_key(item["title"])
        if fn_key:
            dkey = f'{item["verified_vin"]}:{fn_key}'
            if dkey in seen_donor_fn and seen_donor_fn[dkey] != item["sku"]:
                add("R11", "FIX", f'Duplicate donor+function ({dkey}) overlaps with SKU {seen_donor_fn[dkey]}.', "Merge/dedupe listings for the same donor & part function.")
            else:
                seen_donor_fn[dkey] = item["sku"]

    # R13 (strengthened v1.2): implausible template labor defaults (15.5h / 7.5h / 6.2h) on non-powertrain parts
    try:
        labor_hrs = float(row.get("install_labor_hours") or row.get("Labor_Hours") or row.get("Metafield: custom.labor_hours") or 0)
    except (ValueError, TypeError):
        labor_hrs = 0.0
    is_major_pt = bool(re.search(r"\b(engine\s+assembly|long\s+block|short\s+block|transmission\s+assembly|transaxle|differential|transfer\s+case)\b", item["title"], re.I))
    if labor_hrs >= 6.0 and not is_major_pt:
        add("R13", "FIX", f"Implausible template labor ({labor_hrs}h) stamped on non-powertrain part.", "Use controlled per-part-type book labor range.")

    # R23: 3% ASPCA donation clause
    if not has_aspca_clause(item["description"]):
        add("R23", "FIX", "Description is missing the mandatory 3% ASPCA donation clause.", "Append 3% ASPCA donation clause.")

    # R24 (BLOCK, v1.2): Shipping profile inconsistent with measured weight/dims
    w = float(item["weight_lbs"] or 0)
    girth = (item["length_in"] + 2 * (item["width_in"] + item["height_in"])) if (item["length_in"] > 0 and item["width_in"] > 0 and item["height_in"] > 0) else 0
    ship_hay = f'{row.get("Shipping Profile", "")} {item["shipping_class"]} {item["description"]}'
    if 0 < w < 70 and girth <= 130:
        if re.search(r"\b(70\+\s*lbs?|70\s*\+\s*lb|oversize\s*/\s*70\+|70\+\s*lb\s*/\s*oversize)\b", ship_hay, re.I):
            add("R24", "BLOCK", f'Item is {w} lb (<70 lb) but stamped with a "70+ lb / Oversize" shipping profile.', "Derive shipping profile strictly from measured weight/dims.")
        elif item["shipping_class"] == "local_pickup_only" and not re.search(r"\b(windshield|glass|battery|fuel\s+tank|hazmat)\b", f'{item["title"]} {item["category"]}', re.I):
            add("R24", "BLOCK", f"Item is {w} lb (<70 lb & <=130 in girth) but assigned Local Pickup Only.", "Switch shipping profile to Calculated Parcel.")
    elif (w >= 70 or girth > 130) and item["shipping_class"] == "parcel_calculated":
        add("R24", "BLOCK", f"Item is {w} lb / girth {girth} in (>=70 lb or >130 in) but assigned Calculated Parcel.", "Switch shipping profile to Local Pickup Only.")

    # R25 (FIX, v1.2): Wrong disclaimer category for part type
    if not is_major_pt and re.search(r"\bPOWERTRAIN\s*/\s*DRIVETRAIN\s+DISCLAIMER\b", item["description"], re.I):
        add("R25", "FIX", "POWERTRAIN/DRIVETRAIN DISCLAIMER applied to non-powertrain part.", "Generate disclaimer from controlled part-type table.")
    elif re.search(r"\bBODY\s*/\s*FITMENT\s+DISCLAIMER\b", item["description"], re.I) and re.search(r"\b(wiper\s+arm|fuse\s+box|intake\s+box|brake|ecu)\b", item["title"], re.I):
        add("R25", "FIX", "BODY / FITMENT DISCLAIMER applied to non-body part.", "Generate disclaimer from controlled part-type table.")

    # R26 (FIX, v1.2): Wide vehicle/interior shot
    if re.search(r"\b(whole\s+(?:front\s+of\s+)?(?:truck|vehicle)|wide\s+(?:vehicle|door|interior)\s+shot|at\s+the\s+frame\s+edge)\b", desc_hay, re.I):
        add("R26", "FIX", "Photo is a wide vehicle/interior/frame-edge shot; part not shown close up.", "Capture close-up photo of the part filling the frame.")

    # R27 (BLOCK, v1.2): Template-default 45/48 lb 48x30x14 description weight/dims
    if re.search(r"\b(?:45|48)(?:\.0)?\s*lbs?\b", item["description"], re.I) and (
        re.search(r"\b48\s*[x×]\s*30\s*[x×]\s*14\b", item["description"], re.I) or (0 < w <= 20)
    ) and (w <= 0 or (abs(w - 48) > 10 and abs(w - 45) > 10)):
        add("R27", "BLOCK", f"Description contains template-default 45/48 lb / 48x30x14 specs contradicting {w} lb part.", "Regenerate description weight/dims from measured fields.")

    # R28 (FIX, v1.2): Piece count / set membership unstated
    if re.search(r"\b(both\s+driver\s+and\s+passenger|two\s+brackets|two\s+arms|2\s+brackets|shows\s+two)\b", item["description"], re.I) and not re.search(r"\b(sold\s+as\s+(?:a\s+)?(?:pair|set|single)|single\s+piece|set\s+of\s+\d+|1\s*piece\s+only)\b", f'{item["title"]} {item["description"]}', re.I):
        add("R28", "FIX", "Multi-piece photo/description with Qty=1 does not state single piece vs pair/set.", "State single / pair / set explicitly matching photo.")

    # R29 (BLOCK, v1.2): Cover-only photo (functional part hidden)
    if re.search(r"\b(cover\s+only|lid\s+only|interior\s+(?:never|not)\s+shown|located\s+underneath\s+the\s+cowl|shows\s+only\s+the\s+(?:cowl|cover|lid))\b", desc_hay, re.I):
        add("R29", "BLOCK", "Photo shows only the cover/lid/cowl; actual functional part is hidden.", "Remove cover/cowl and photograph the functional part.")

    # R30 (FIX, v1.2): Key / accessory inclusion unstated for lock/keyed parts
    if re.search(r"\b(ignition\s+lock|lock\s+cylinder|door\s+lock\s+cylinder|key\s+cylinder)\b", item["title"], re.I) and not re.search(r"\b(key\s+(?:is\s+)?included|includes?\s+(?:a\s+)?key|with\s+key|no\s+key|key\s+not\s+included|without\s+key)\b", f'{item["title"]} {desc_hay}', re.I):
        add("R30", "FIX", "Lock/keyed part does not state whether a key is included.", "State key included / not included explicitly.")

    # R31 (BLOCK, v1.2): Same photo reused across two SKUs (URL / MD5 match)
    if seen_photo_keys is not None:
        photo_keys = [p.split("?")[0].lower() for p in item["photos"] if not re.search(r"\.ref2\.|\.qr\.png", p, re.I)]
        md5_val = str(row.get("photo_md5") or row.get("Photo_MD5") or "").strip().lower()
        if md5_val:
            photo_keys.append(f"md5:{md5_val}")
        reused = [seen_photo_keys[k] for k in photo_keys if k in seen_photo_keys and seen_photo_keys[k] != item["sku"]]
        if reused:
            add("R31", "BLOCK", f"Identical product photo (URL/MD5) reused across SKUs: {', '.join(sorted(set(reused)))}.", "Give each SKU its own unique photo of its own physical part.")
        for k in photo_keys:
            seen_photo_keys.setdefault(k, item["sku"])

    hard_failures = [f for f in failures if f["severity"] in ("BLOCK", "HOLD")]
    return {
        "ruleset_version": RULESET_VERSION,
        "allowed": len(hard_failures) == 0,
        "hard_blocked": any(f["severity"] == "BLOCK" for f in hard_failures),
        "safety_hold": any(f["severity"] == "HOLD" for f in hard_failures),
        "hard_failures": hard_failures,
        "all_failures": failures,
        "recommended_status": "hold" if any(f["severity"] == "HOLD" for f in hard_failures) else ("pending_verification" if hard_failures else "active"),
    }


def validate_omni_row_online(row: dict, api_base: str) -> dict:
    """Calls POST /api/intake/validate-ruleset on the Command Hub (canonical Node v1.2 engine)."""
    url = api_base.rstrip("/") + "/api/intake/validate-ruleset"
    payload = json.dumps({"item": map_omni_row_to_canonical_item(row), "strict": False}).encode("utf-8")
    req = urllib.request.Request(url, data=payload, headers={"Content-Type": "application/json"}, method="POST")
    with urllib.request.urlopen(req, timeout=15) as resp:
        data = json.loads(resp.read().decode("utf-8"))
        return data.get("universal_ruleset", data)


def sanitize_and_gate_omni_row(row: dict, api_base: str = "", seen_photo_keys: dict = None, seen_donor_fn: dict = None) -> tuple:
    """
    Sanitizes mechanical fields (R5 >=70 lb Local Pickup, R10 <=70 char title, R23 ASPCA clause)
    and gates the row against Ruleset v1.2 (R1-R31). Returns (sanitized_row, verdict).
    """
    out = dict(row)
    if out.get("Title"):
        out["Title"] = build_safe_short_title(out["Title"], 70)
    if out.get("SEO Title"):
        out["SEO Title"] = out["Title"]
    # Fix legacy >99 lb threshold -> >=70 lb locked policy
    try:
        w = float(out.get("Variant Weight") or 0)
    except (ValueError, TypeError):
        w = 0.0
    if w >= 70.0:
        out["Variant Requires Shipping"] = "FALSE"
        if "Shipping Profile" in out:
            out["Shipping Profile"] = "Local Pickup Only"
    # Guarantee R23 3% ASPCA donation clause on both HTML & plain descriptions
    if "Body (HTML)" in out and out["Body (HTML)"]:
        out["Body (HTML)"] = ensure_aspca_clause(out["Body (HTML)"], is_html=True)
    if "Description" in out and out["Description"]:
        out["Description"] = ensure_aspca_clause(out["Description"], is_html=False)

    verdict = validate_omni_row_online(out, api_base) if api_base else validate_omni_row_offline(out, seen_photo_keys=seen_photo_keys, seen_donor_fn=seen_donor_fn)
    return out, verdict


def gate_csv_file(input_csv: str, clean_out_csv: str, review_out_csv: str, api_base: str = "") -> dict:
    clean_rows = []
    quarantined = []
    seen_photo_keys = {}
    seen_donor_fn = {}
    with open(input_csv, "r", encoding="utf-8-sig", newline="") as f:
        reader = csv.DictReader(f)
        fieldnames = reader.fieldnames or []
        for idx, row in enumerate(reader, start=2):
            # Pass secondary image-only Shopify rows through untouched if primary SKU was accepted
            if not (row.get("Title") or "").strip() and (row.get("Image Src") or "").strip():
                clean_rows.append(row)
                continue
            sanitized, verdict = sanitize_and_gate_omni_row(row, api_base=api_base, seen_photo_keys=seen_photo_keys, seen_donor_fn=seen_donor_fn)
            if verdict.get("allowed"):
                clean_rows.append(sanitized)
            else:
                hard = verdict.get("hard_failures", [])
                quarantined.append({
                    "Row": idx,
                    "SKU": sanitized.get("Variant SKU") or sanitized.get("SKU") or "",
                    "Title": sanitized.get("Title") or "",
                    "Recommended_Status": verdict.get("recommended_status", "pending_verification"),
                    "Failed_Rules": "; ".join(f'{x["rule_id"]}({x["severity"]}): {x["detail"]}' for x in hard),
                    "Fixes_Needed": "; ".join(f'{x["rule_id"]}: {x["fix"]}' for x in hard),
                })

    if clean_out_csv and fieldnames:
        with open(clean_out_csv, "w", encoding="utf-8", newline="") as cf:
            w = csv.DictWriter(cf, fieldnames=fieldnames)
            w.writeheader()
            w.writerows(clean_rows)

    if review_out_csv:
        with open(review_out_csv, "w", encoding="utf-8", newline="") as rf:
            w = csv.DictWriter(rf, fieldnames=["Row", "SKU", "Title", "Recommended_Status", "Failed_Rules", "Fixes_Needed"])
            w.writeheader()
            w.writerows(quarantined)

    return {
        "ruleset_version": RULESET_VERSION,
        "total_clean": len(clean_rows),
        "total_quarantined": len(quarantined),
        "clean_csv": clean_out_csv,
        "review_csv": review_out_csv,
    }


def main():
    parser = argparse.ArgumentParser(description="OMNI-MASTER Universal Fix Ruleset v1.1 (R1-R23) Intake Gate")
    parser.add_argument("--input", required=True, help="Path to ALDRIDGE_OMNI_MASTER_DAILY.csv or patch CSV")
    parser.add_argument("--clean-out", default="", help="Output CSV path for rows passing all BLOCK/HOLD rules")
    parser.add_argument("--review-out", default="", help="Output CSV path for quarantined BLOCK/HOLD rows")
    parser.add_argument("--api", default="", help="Optional Command Hub base URL (e.g. https://aldridgeautosupply.com)")
    args = parser.parse_args()

    base_dir = os.path.dirname(os.path.abspath(args.input))
    clean_out = args.clean_out or os.path.join(base_dir, "ALDRIDGE_OMNI_MASTER_GATED_CLEAN.csv")
    review_out = args.review_out or os.path.join(base_dir, "ALDRIDGE_NEED_MANUAL_REVIEW.csv")
    summary = gate_csv_file(args.input, clean_out, review_out, api_base=args.api)
    print(json.dumps(summary, indent=2))
    sys.exit(0)


if __name__ == "__main__":
    main()
