/**
 * Item-Specific Market/Condition Pricing, Vehicle/Engine/Part Book Labor,
 * and Condition-Edited Bay Installation Disclaimer Engine (v33.3).
 *
 * ZERO hardcoded default price fallbacks ($95 / $135 / $145) and ZERO generic
 * labor-hour fallbacks (1.5 hr / 12.0 hr). Every item receives a vehicle-, engine-,
 * component-, and condition-specific valuation and book-time labor calculation at $174.99/hr.
 */

const SHOP_LABOR_RATE_STANDARD = 174.99;

/* ==================== CANONICAL VERIFIED ITEM OVERRIDES ==================== */
const CANONICAL_ITEM_OVERRIDES = {
  'ALD-10TOY-5-7L-8-CYL-3UR-EA9E': {
    title: '2010 TOYOTA Tundra 5.7L 8-Cyl 3UR-FBE Engine Assembly Core OEM',
    condition: 'Used',
    condition_grade: 'core_rebuildable',
    price_we_pull: 1650.00,
    install_labor_hours: 20.0,
    labor_rate: SHOP_LABOR_RATE_STANDARD,
    bay_install_labor: 3499.80,
    bay_install_total: 5149.80,
    defect_disclosure:
      'Rebuildable OEM Engine Assembly Core removed from a 2010 Toyota Tundra 5.7L V8 3UR-FBE (VIN 5TFHW5F12AX134337). Sold strictly as a rebuildable core (not a guaranteed turn-key running engine). Visually complete long block with intake/exhaust manifolds and visible surface grime/wear consistent with mileage; full pre-install teardown inspection, gasket/seal refresh, and transfer of vehicle-specific ancillaries are required.',
    bay_install_disclaimer:
      'Optional Certified Bay Installation Estimate (University Place, WA 98467): 20.0 book hrs x $174.99/hr = $3,499.80 labor + $1,650.00 core = $5,149.80 estimated installed base. CORE INSTALLATION DISCLAIMER: Because this 2010 Toyota Tundra 5.7L 3UR-FBE is sold as a Rebuildable OEM Engine Core, installation warranty activation requires pre-install shop teardown/machine-shop inspection, rebuild/refresh of wear components & gaskets, fluids/filters, and transfer of recipient-vehicle-specific ancillaries, harness, and sensors (billed separately as needed; final written estimate confirmed prior to bay work).'
  }
};

function round2(n) {
  return Math.round(Number(n || 0) * 100) / 100;
}

function normalizeBookHours(n) {
  const v = Number(n || 0);
  if (!Number.isFinite(v) || v <= 0) return 0;
  return Math.max(0.25, Math.round(v * 100) / 100);
}

/* ==================== CONDITION GRADE DETECTION ==================== */
function detectConditionGrade(item = {}) {
  const skuUpper = String(item.sku || '').trim().toUpperCase();
  if (CANONICAL_ITEM_OVERRIDES[skuUpper]?.condition_grade) {
    return CANONICAL_ITEM_OVERRIDES[skuUpper].condition_grade;
  }
  const explicit = String(item.condition_grade || '').trim().toLowerCase();
  const isVerified = Number(item.pricing_labor_verified || 0) === 1;
  if (explicit === 'core_rebuildable' || explicit === 'new_oem') {
    return explicit;
  }
  if (isVerified && explicit === 'used_tested_oem') {
    return explicit;
  }
  const rawCond = String(item.condition || '').trim().toLowerCase();
  if (rawCond === 'new') return 'new_oem';
  const haystack = [
    item.title || '',
    item.condition || '',
    item.defect_disclosure || '',
    item.description || ''
  ].join(' ');
  if (
    /\b(engine\s+core|rebuildable\s+core|core\s+only|for\s+rebuild|needs\s+rebuild|as-is\s+core|non[- ]?running|seized|knocking|blown\s+(?:head|gasket|motor|engine)|core\s+oem|transmission\s+core|rebuilder\s+core)\b/i.test(
      haystack
    )
  ) {
    return 'core_rebuildable';
  }
  return 'used_tested_oem';
}

/* ==================== VEHICLE / ENGINE PLATFORM PROFILE ==================== */
function resolveVehiclePlatformProfile(item = {}) {
  const combined = [
    item.fitment_years || '',
    item.fitment_make || '',
    item.fitment_model || '',
    item.fitment_engine || '',
    item.title || '',
    item.verified_vin || item.donor_vin || ''
  ]
    .join(' ')
    .toLowerCase();

  if (combined.includes('5tfhw5f12ax134337') || (combined.includes('tundra') && /5\.7|3ur|2010/i.test(combined))) {
    return {
      key: '2010_toyota_tundra_57_v8',
      label: '2010 Toyota Tundra 5.7L V8 (3UR-FBE)',
      engine_rr_hours: 20.0,
      trans_rr_hours: 7.5,
      transfer_case_hours: 4.5,
      diff_hours: 4.5,
      starter_hours: 3.8, // 3UR-FE/FBE starter sits under passenger exhaust manifold/heat shield
      alternator_hours: 2.8,
      ac_comp_hours: 2.5,
      radiator_hours: 2.4,
      steering_rack_hours: 4.8,
      price_multiplier: 1.35,
      engine_runner_market: 3450,
      engine_core_market: 1650
    };
  }
  if (combined.includes('jtebu5jr5d5117391') || (combined.includes('4runner') && /2012|2013|5th/i.test(combined))) {
    return {
      key: '2013_toyota_4runner_40_v6',
      label: '2012-2013 Toyota 4Runner 4.0L V6 (1GR-FE)',
      engine_rr_hours: 16.5,
      trans_rr_hours: 6.5,
      transfer_case_hours: 4.0,
      diff_hours: 4.0,
      starter_hours: 2.2,
      alternator_hours: 2.0,
      ac_comp_hours: 2.2,
      radiator_hours: 2.2,
      steering_rack_hours: 4.5,
      price_multiplier: 1.30,
      engine_runner_market: 2450,
      engine_core_market: 1250
    };
  }
  if (combined.includes('jtebu14r440045312') || (combined.includes('4runner') && /2004|2003|2005/i.test(combined))) {
    const isV8 = /4\.7|2uz|v8/i.test(combined);
    return {
      key: '2004_toyota_4runner',
      label: isV8 ? '2004 Toyota 4Runner 4.7L V8 (2UZ-FE)' : '2004 Toyota 4Runner 4.0L V6 (1GR-FE)',
      engine_rr_hours: isV8 ? 17.5 : 15.5,
      trans_rr_hours: 6.0,
      transfer_case_hours: 3.8,
      diff_hours: 3.8,
      starter_hours: isV8 ? 4.2 : 2.1,
      alternator_hours: isV8 ? 2.6 : 1.9,
      ac_comp_hours: 2.1,
      radiator_hours: 2.0,
      steering_rack_hours: 4.2,
      price_multiplier: 1.15,
      engine_runner_market: isV8 ? 2250 : 1850,
      engine_core_market: isV8 ? 1100 : 950
    };
  }
  if (combined.includes('jtmbf4dv1ad035337') || combined.includes('rav4')) {
    const isV6 = /3\.5|2gr|v6/i.test(combined);
    return {
      key: '2010_toyota_rav4',
      label: isV6 ? '2010 Toyota RAV4 3.5L V6' : '2010 Toyota RAV4 2.5L I4 (2AR-FE)',
      engine_rr_hours: isV6 ? 16.5 : 14.5,
      trans_rr_hours: 7.2,
      transfer_case_hours: 4.0,
      diff_hours: 3.2,
      starter_hours: 1.5,
      alternator_hours: 1.8,
      ac_comp_hours: 2.2,
      radiator_hours: 2.1,
      steering_rack_hours: 4.0,
      price_multiplier: 1.10,
      engine_runner_market: isV6 ? 2100 : 1550,
      engine_core_market: isV6 ? 950 : 750
    };
  }
  if (combined.includes('1d7he48k56s679400') || combined.includes('dakota')) {
    const isV8 = /4\.7|v8/i.test(combined);
    return {
      key: '2006_dodge_dakota',
      label: isV8 ? '2006 Dodge Dakota 4.7L V8' : '2006 Dodge Dakota 3.7L V6',
      engine_rr_hours: isV8 ? 16.5 : 15.0,
      trans_rr_hours: 6.2,
      transfer_case_hours: 3.5,
      diff_hours: 3.8,
      starter_hours: 1.8,
      alternator_hours: 1.4,
      ac_comp_hours: 2.0,
      radiator_hours: 1.9,
      steering_rack_hours: 3.6,
      price_multiplier: 0.95,
      engine_runner_market: isV8 ? 1750 : 1450,
      engine_core_market: isV8 ? 850 : 700
    };
  }
  if (combined.includes('jhlrd78866c009763') || combined.includes('cr-v') || combined.includes('crv')) {
    return {
      key: '2006_honda_crv_24',
      label: '2005-2006 Honda CR-V 2.4L I4 (K24A1)',
      engine_rr_hours: 13.5,
      trans_rr_hours: 6.8,
      transfer_case_hours: 3.5,
      diff_hours: 2.8,
      starter_hours: 2.1, // K24 starter sits beneath intake manifold
      alternator_hours: 1.6,
      ac_comp_hours: 2.3,
      radiator_hours: 1.8,
      steering_rack_hours: 3.8,
      price_multiplier: 1.05,
      engine_runner_market: 1350,
      engine_core_market: 650
    };
  }
  if (combined.includes('3c3cffbr7ct380721') || combined.includes('fiat')) {
    return {
      key: '2012_fiat_500_14',
      label: '2012 Fiat 500 1.4L I4 MultiAir',
      engine_rr_hours: 11.5,
      trans_rr_hours: 5.8,
      transfer_case_hours: 3.0,
      diff_hours: 2.8,
      starter_hours: 1.6,
      alternator_hours: 2.2,
      ac_comp_hours: 2.4,
      radiator_hours: 2.2,
      steering_rack_hours: 3.5,
      price_multiplier: 0.92,
      engine_runner_market: 1250,
      engine_core_market: 600
    };
  }

  // Vehicle-agnostic inferred platform profile based on displacement/cylinders (never a generic 12h fallback)
  const isV8 = /\b(5\.[0-9]|6\.[0-9]|4\.7|v8|8-?cyl)\b/i.test(combined);
  const isV6 = /\b(3\.[0-9]|4\.0|v6|6-?cyl)\b/i.test(combined);
  return {
    key: isV8 ? 'v8_truck_suv' : isV6 ? 'v6_suv_midsize' : 'i4_compact_crossover',
    label: [item.fitment_years, item.fitment_make, item.fitment_model, item.fitment_engine].filter(Boolean).join(' ').trim() || 'OEM Donor Vehicle',
    engine_rr_hours: isV8 ? 18.5 : isV6 ? 15.5 : 13.0,
    trans_rr_hours: isV8 ? 7.0 : isV6 ? 6.2 : 5.8,
    transfer_case_hours: 3.8,
    diff_hours: isV8 ? 4.2 : 3.4,
    starter_hours: isV8 ? 2.6 : 1.7,
    alternator_hours: isV8 ? 2.2 : 1.7,
    ac_comp_hours: 2.2,
    radiator_hours: 2.0,
    steering_rack_hours: 4.0,
    price_multiplier: isV8 ? 1.20 : isV6 ? 1.08 : 1.0,
    engine_runner_market: isV8 ? 2400 : isV6 ? 1750 : 1350,
    engine_core_market: isV8 ? 1150 : isV6 ? 850 : 650
  };
}

/* ==================== GRANULAR COMPONENT BOOK LABOR & MARKET VALUATION TABLE ==================== */
const COMPONENT_SPECS = [
  // Powertrain & Drivetrain Major Assemblies
  {
    key: 'complete_engine',
    domain: 'powertrain',
    match: /\b(complete\s*engine|engine\s*assembly|engine\s*core|engine\s*long\s*block|long\s*block|short\s*block|5\.7l\s+(?:v8\s+|8-?cyl\s+)?(?:3ur-?f(?:b)?e\s+)?engine|4\.0l\s+(?:v6\s+|6-?cyl\s+)?(?:1gr-?fe\s+)?engine|2\.4l\s+(?:i4\s+)?engine|1\.4l\s+(?:i4\s+)?engine|engine\s+4\.0l|engine\s+5\.7l|3ur-?f(?:b)?e\s+engine)\b/i,
    exclude: /\b(starter|blower|wiper|window|mirror|seat|actuator|pump|alternator|compressor|mount|bracket|cover|sensor|harness|wire|module|ecm|ecu|pcm|computer|control|cooling\s*fan|fan\s*blade|oil\s*pan|valve\s*cover|hose|dipstick|pulley|shield|under\s*cover|splash|hood|bay\s*fuse|manifold|coil|injector|throttle|transmission|transfer|radiator|cradle|subframe)\b/i,
    hoursFn: (p, t) => (/\bshort\s*block\b/i.test(t) ? normalizeBookHours(p.engine_rr_hours + 3.0) : p.engine_rr_hours),
    priceFn: (p, condGrade, t) => {
      if (condGrade === 'core_rebuildable' || /\b(core|short\s*block)\b/i.test(t)) return p.engine_core_market;
      if (/\blong\s*block\b/i.test(t)) return Math.round(p.engine_runner_market * 0.78);
      return p.engine_runner_market;
    }
  },
  {
    key: 'transmission_assembly',
    domain: 'powertrain',
    match: /\b(automatic\s*transmission|manual\s*transmission|transmission\s*assembly|transaxle\s*assembly|gearbox\s*assembly|\btransmission\b(?!.*(mount|cooler|line|hose|sensor|switch|shifter|cable|pan|module|tcm|control|harness|bracket|dipstick|tube|crossmember|knob|bezel|boot)))\b/i,
    hoursFn: (p) => p.trans_rr_hours,
    priceFn: (p, condGrade) => Math.round((condGrade === 'core_rebuildable' ? 550 : 1250) * p.price_multiplier)
  },
  {
    key: 'transfer_case',
    domain: 'powertrain',
    match: /\b(transfer\s*case)\b/i,
    exclude: /\b(actuator|motor|switch|sensor|module|shift\s*knob|mount|harness)\b/i,
    hoursFn: (p) => p.transfer_case_hours,
    priceFn: (p, condGrade) => Math.round((condGrade === 'core_rebuildable' ? 280 : 620) * p.price_multiplier)
  },
  {
    key: 'differential_carrier',
    domain: 'drivetrain',
    match: /\b(front\s*differential|rear\s*differential|differential\s*(?:assembly|carrier|housing|third\s*member)|rear\s*axle\s*assembly|front\s*axle\s*assembly|axle\s*housing)\b/i,
    exclude: /\b(mount|sensor|switch|actuator|plug|breather|cover\s*gasket|seal)\b/i,
    hoursFn: (p) => p.diff_hours,
    priceFn: (p, condGrade) => Math.round((condGrade === 'core_rebuildable' ? 240 : 540) * p.price_multiplier)
  },
  {
    key: 'cylinder_head',
    domain: 'powertrain',
    match: /\b(cylinder\s*head)\b/i,
    exclude: /\b(bolt|gasket|cover|sensor|temp)\b/i,
    hoursFn: (p) => (p.engine_rr_hours >= 16 ? 11.5 : 8.5),
    priceFn: (p, condGrade) => Math.round((condGrade === 'core_rebuildable' ? 195 : 420) * p.price_multiplier)
  },
  {
    key: 'steering_rack',
    domain: 'chassis',
    match: /\b(steering\s*rack|rack\s*and\s*pinion|steering\s*gear\s*box|power\s*steering\s*rack)\b/i,
    exclude: /\b(boot|line|hose|tie\s*rod\s*end|reservoir|mount|bushing)\b/i,
    hoursFn: (p) => p.steering_rack_hours,
    priceFn: (p) => Math.round(265 * p.price_multiplier)
  },
  {
    key: 'subframe_crossmember',
    domain: 'chassis',
    match: /\b(subframe|k-?frame|engine\s*cradle|front\s*crossmember|rear\s*crossmember|frame\s*crossmember)\b/i,
    hoursFn: () => 5.0,
    priceFn: (p) => Math.round(295 * p.price_multiplier)
  },
  {
    key: 'heater_core_hvac_box',
    domain: 'hvac',
    match: /\b(heater\s*core|evaporator\s*core|hvac\s*heater\s*box|hvac\s*housing\s*assembly|complete\s*dashboard|dashboard\s*assembly)\b/i,
    hoursFn: () => 7.5,
    priceFn: (p) => Math.round(240 * p.price_multiplier)
  },
  {
    key: 'fuel_tank',
    domain: 'fuel',
    match: /\b(fuel\s*tank|gas\s*tank)\b/i,
    exclude: /\b(cap|door|lid|strap|neck|filler|pump|sending\s*unit|sensor|shield)\b/i,
    hoursFn: () => 3.5,
    priceFn: (p) => Math.round(215 * p.price_multiplier)
  },
  {
    key: 'exhaust_manifold',
    domain: 'powertrain',
    match: /\b(exhaust\s*manifold|exhaust\s*header)\b/i,
    exclude: /\b(heat\s*shield|gasket|stud|bolt|sensor)\b/i,
    hoursFn: (p) => (p.engine_rr_hours >= 18 ? 4.5 : 3.0),
    priceFn: (p) => Math.round(165 * p.price_multiplier)
  },
  {
    key: 'intake_manifold',
    domain: 'powertrain',
    match: /\b(intake\s*manifold|upper\s*intake\s*plenum|lower\s*intake)\b/i,
    exclude: /\b(gasket|sensor|map\s*sensor|hose|boot|duct|air\s*box|filter|cover)\b/i,
    hoursFn: (p) => (p.engine_rr_hours >= 16 ? 3.2 : 2.2),
    priceFn: (p) => Math.round(175 * p.price_multiplier)
  },
  {
    key: 'driveshaft',
    domain: 'drivetrain',
    match: /\b(driveshaft|drive\s*shaft|propeller\s*shaft|prop\s*shaft)\b/i,
    exclude: /\b(carrier\s*bearing|bolt|yoke\s*seal)\b/i,
    hoursFn: () => 1.5,
    priceFn: (p) => Math.round(210 * p.price_multiplier)
  },
  {
    key: 'cv_axle_shaft',
    domain: 'drivetrain',
    match: /\b(cv\s*axle|axle\s*shaft|half\s*shaft|front\s*axle\s*cv)\b/i,
    hoursFn: () => 1.8,
    priceFn: (p) => Math.round(115 * p.price_multiplier)
  },
  {
    key: 'starter_motor',
    domain: 'electrical_charging',
    match: /\b(starter\s*motor|\bstarter\b)\b/i,
    exclude: /\b(relay|switch|button|solenoid\s*wire|cable)\b/i,
    hoursFn: (p) => p.starter_hours,
    priceFn: (p) => Math.round(110 * p.price_multiplier)
  },
  {
    key: 'alternator',
    domain: 'electrical_charging',
    match: /\b(alternator|charging\s*generator)\b/i,
    exclude: /\b(bracket|pulley|belt|harness|plug|connector)\b/i,
    hoursFn: (p) => p.alternator_hours,
    priceFn: (p) => Math.round(145 * p.price_multiplier)
  },
  {
    key: 'ac_compressor',
    domain: 'hvac',
    match: /\b(a\/?c\s*compressor|air\s*conditioning\s*compressor)\b/i,
    exclude: /\b(clutch\s*relay|line|hose|bracket|switch)\b/i,
    hoursFn: (p) => p.ac_comp_hours,
    priceFn: (p) => Math.round(155 * p.price_multiplier)
  },
  {
    key: 'radiator_condenser',
    domain: 'cooling',
    match: /\b(radiator\s*assembly|\bradiator\b|a\/?c\s*condenser|cooling\s*condenser)\b/i,
    exclude: /\b(cap|hose|overflow|reservoir|fan|shroud|support\s*cover|bracket|stay)\b/i,
    hoursFn: (p) => p.radiator_hours,
    priceFn: (p) => Math.round(145 * p.price_multiplier)
  },
  {
    key: 'cooling_fan_shroud',
    domain: 'cooling',
    match: /\b(cooling\s*fan|radiator\s*fan|fan\s*shroud|fan\s*clutch|electric\s*fan)\b/i,
    exclude: /\b(relay|resistor|switch|sensor)\b/i,
    hoursFn: () => 1.3,
    priceFn: (p) => Math.round(115 * p.price_multiplier)
  },
  {
    key: 'fuel_pump_module',
    domain: 'fuel',
    match: /\b(fuel\s*pump|fuel\s*sending\s*unit|high\s*pressure\s*fuel\s*pump)\b/i,
    exclude: /\b(relay|module\s*driver|fuse|cap|cover)\b/i,
    hoursFn: () => 2.2,
    priceFn: (p) => Math.round(135 * p.price_multiplier)
  },
  {
    key: 'power_steering_pump',
    domain: 'chassis',
    match: /\b(power\s*steering\s*pump|ps\s*pump)\b/i,
    hoursFn: () => 2.0,
    priceFn: (p) => Math.round(125 * p.price_multiplier)
  },
  {
    key: 'abs_pump_actuator',
    domain: 'brakes_electronic',
    match: /\b(abs\s*pump|abs\s*actuator|abs\s*hydraulic|brake\s*actuator|anti[- ]?lock\s*brake\s*pump|abs\s*module)\b/i,
    hoursFn: () => 2.5,
    priceFn: (p) => Math.round(245 * p.price_multiplier)
  },
  {
    key: 'brake_booster_master',
    domain: 'brakes',
    match: /\b(brake\s*booster|master\s*cylinder)\b/i,
    exclude: /\b(cap|reservoir\s*cap|sensor|switch)\b/i,
    hoursFn: () => 2.3,
    priceFn: (p) => Math.round(145 * p.price_multiplier)
  },
  {
    key: 'brake_caliper',
    domain: 'brakes',
    match: /\b(brake\s*caliper)\b/i,
    exclude: /\b(bolt|pin|clip|bracket\s*only)\b/i,
    hoursFn: () => 1.2,
    priceFn: (p) => Math.round(75 * p.price_multiplier)
  },
  {
    key: 'steering_knuckle_hub',
    domain: 'chassis',
    match: /\b(spindle|steering\s*knuckle|wheel\s*hub|hub\s*bearing|wheel\s*bearing\s*assembly)\b/i,
    hoursFn: () => 2.2,
    priceFn: (p) => Math.round(145 * p.price_multiplier)
  },
  {
    key: 'strut_shock_spring',
    domain: 'chassis',
    match: /\b(strut\s*assembly|front\s*strut|rear\s*strut|coilover|shock\s*absorber|coil\s*spring|leaf\s*spring)\b/i,
    exclude: /\b(mount\s*cap|nut|bolt|sensor|hood\s*strut|liftgate\s*strut|tailgate\s*strut|hatch\s*strut)\b/i,
    hoursFn: () => 1.8,
    priceFn: (p) => Math.round(115 * p.price_multiplier)
  },
  {
    key: 'control_arm',
    domain: 'chassis',
    match: /\b(control\s*arm|trailing\s*arm|suspension\s*arm|lateral\s*link|track\s*bar|panhard\s*bar|sway\s*bar|stabilizer\s*bar)\b/i,
    exclude: /\b(end\s*link|bushing\s*only|bolt)\b/i,
    hoursFn: () => 1.8,
    priceFn: (p) => Math.round(95 * p.price_multiplier)
  },
  {
    key: 'steering_column',
    domain: 'chassis',
    match: /\b(steering\s*column|intermediate\s*steering\s*shaft|steering\s*shaft)\b/i,
    exclude: /\b(cover|shroud|switch|wheel|trim|bezel)\b/i,
    hoursFn: () => 2.5,
    priceFn: (p) => Math.round(185 * p.price_multiplier)
  },
  {
    key: 'ecm_pcm_tcm_module',
    domain: 'electronics_programmed',
    match: /\b(ecm|pcm|ecu|tcm|bcm|engine\s*control\s*module|powertrain\s*control|transmission\s*control\s*module|body\s*control\s*module|computer\s*module|immobilizer|smart\s*key\s*module|4wd\s*control\s*module|transfer\s*case\s*module|amplifier|amp\s*module)\b/i,
    hoursFn: () => 1.2,
    priceFn: (p) => Math.round(185 * p.price_multiplier)
  },
  {
    key: 'instrument_cluster',
    domain: 'electronics_programmed',
    match: /\b(instrument\s*cluster|speedometer|gauge\s*cluster|odometer\s*cluster)\b/i,
    exclude: /\b(bezel|trim|lens\s*only)\b/i,
    hoursFn: () => 1.0,
    priceFn: (p) => Math.round(155 * p.price_multiplier)
  },
  {
    key: 'radio_head_unit_nav',
    domain: 'electronics',
    match: /\b(radio|stereo|head\s*unit|navigation|infotainment|cd\s*player|display\s*screen|touchscreen)\b/i,
    exclude: /\b(knob|bezel|trim|antenna\s*mast|speaker|bracket)\b/i,
    hoursFn: () => 1.0,
    priceFn: (p) => Math.round(165 * p.price_multiplier)
  },
  {
    key: 'fuse_box_tipm',
    domain: 'electronics',
    match: /\b(fuse\s*box|junction\s*box|tipm|ipdm|relay\s*box|power\s*distribution)\b/i,
    exclude: /\b(lid|cover\s*only)\b/i,
    hoursFn: () => 1.5,
    priceFn: (p) => Math.round(175 * p.price_multiplier)
  },
  {
    key: 'wiring_harness',
    domain: 'electronics',
    match: /\b(wiring\s*harness|engine\s*harness|wire\s*harness|main\s*harness|door\s*harness)\b/i,
    hoursFn: (_, t) => (/\b(engine|main|dash)\b/i.test(t) ? 4.5 : 1.5),
    priceFn: (p, _, t) => Math.round((/\b(engine|main)\b/i.test(t) ? 210 : 95) * p.price_multiplier)
  },
  {
    key: 'throttle_body',
    domain: 'electronics_programmed',
    match: /\b(throttle\s*body)\b/i,
    hoursFn: () => 1.0,
    priceFn: (p) => Math.round(115 * p.price_multiplier)
  },
  {
    key: 'mass_airflow_sensor',
    domain: 'electronics',
    match: /\b(maf\s*sensor|mass\s*air\s*flow|oxygen\s*sensor|o2\s*sensor|camshaft\s*sensor|crankshaft\s*sensor|knock\s*sensor|abs\s*wheel\s*speed\s*sensor|speed\s*sensor|map\s*sensor|tps\s*sensor|tpms|pressure\s*sensor)\b/i,
    hoursFn: () => 0.75,
    priceFn: (p) => Math.round(55 * p.price_multiplier)
  },
  {
    key: 'ignition_coil_injector',
    domain: 'powertrain_bolt_on',
    match: /\b(ignition\s*coil|coil\s*pack|fuel\s*injector|fuel\s*rail)\b/i,
    hoursFn: () => 1.0,
    priceFn: (p) => Math.round(65 * p.price_multiplier)
  },
  {
    key: 'valve_cover_oil_pan',
    domain: 'powertrain_bolt_on',
    match: /\b(valve\s*cover|oil\s*pan|timing\s*cover)\b/i,
    hoursFn: (_, t) => (/\btiming\s*cover\b/i.test(t) ? 5.5 : 2.2),
    priceFn: (p) => Math.round(110 * p.price_multiplier)
  },
  // Exterior Body Panels, Glass & Lighting
  {
    key: 'complete_door_shell',
    domain: 'body_exterior',
    match: /\b(front\s*door|rear\s*door|driver\s*door|passenger\s*door|door\s*shell|complete\s*door|door\s*assembly|sliding\s*door)\b/i,
    exclude: /\b(handle|latch|actuator|mirror|panel|trim|card|switch|speaker|hinge|glass|window|regulator|motor|weatherstrip|seal|harness|sill|check|armrest|pocket|bezel|molding|lock)\b/i,
    hoursFn: () => 2.5,
    priceFn: (p) => Math.round(365 * p.price_multiplier)
  },
  {
    key: 'hood_tailgate_liftgate',
    domain: 'body_exterior',
    match: /\b(hood\s*panel|hood\s*assembly|engine\s*hood|\bhood\b(?!.*(latch|hinge|strut|prop|cable|release|scoop|insulation|pad|bumper|emblem|seal|switch|sensor))|tailgate|liftgate|rear\s*hatch|trunk\s*lid)\b/i,
    exclude: /\b(handle|latch|hinge|strut|shock|support|cable|camera|emblem|molding|trim|panel|glass|wiper|motor|switch|lock|actuator|garnish|spoiler|light)\b/i,
    hoursFn: () => 2.2,
    priceFn: (p) => Math.round(345 * p.price_multiplier)
  },
  {
    key: 'bumper_fender_quarter',
    domain: 'body_exterior',
    match: /\b(front\s*bumper|rear\s*bumper|bumper\s*cover|bumper\s*assembly|bumper\s*reinforcement|front\s*fender|fender\s*panel|quarter\s*panel|bed\s*side|core\s*support|radiator\s*support)\b/i,
    exclude: /\b(bracket|retainer|liner|flare|trim|molding|valance|lip|grille|bezel|sensor|reflector|fog\s*light|filler|absorber|clip|emblem)\b/i,
    hoursFn: () => 2.2,
    priceFn: (p) => Math.round(275 * p.price_multiplier)
  },
  {
    key: 'sunroof_moonroof_glass',
    domain: 'body_glass',
    match: /\b(sunroof|moonroof|windshield|rear\s*glass|back\s*glass|quarter\s*glass|door\s*glass|window\s*glass)\b/i,
    exclude: /\b(switch|motor|shade|visor|trim|channel|regulator|molding|seal)\b/i,
    hoursFn: (_, t) => (/\b(sunroof|moonroof)\b/i.test(t) ? 3.5 : 1.8),
    priceFn: (p) => Math.round(195 * p.price_multiplier)
  },
  {
    key: 'window_regulator_motor',
    domain: 'body_interior',
    match: /\b(window\s*regulator|window\s*motor|door\s*lock\s*actuator|door\s*latch|hood\s*latch|tailgate\s*latch|wiper\s*motor|wiper\s*linkage|blower\s*motor)\b/i,
    hoursFn: () => 1.3,
    priceFn: (p) => Math.round(75 * p.price_multiplier)
  },
  {
    key: 'headlight_assembly',
    domain: 'lighting',
    match: /\b(headlight|headlamp|head\s*light|head\s*lamp)\b/i,
    exclude: /\b(switch|bulb|ballast|socket|bracket|trim|bezel|filler|washer)\b/i,
    hoursFn: () => 1.0,
    priceFn: (p) => Math.round(165 * p.price_multiplier)
  },
  {
    key: 'taillight_fog_mirror',
    domain: 'lighting',
    match: /\b(tail\s*light|taillight|tail\s*lamp|fog\s*light|fog\s*lamp|third\s*brake\s*light|side\s*mirror|wing\s*mirror|door\s*mirror|view\s*mirror|rearview\s*mirror)\b/i,
    exclude: /\b(switch|cover\s*cap|bezel|bulb|socket)\b/i,
    hoursFn: () => 0.75,
    priceFn: (p) => Math.round(95 * p.price_multiplier)
  },
  {
    key: 'grille_running_board_hitch',
    domain: 'body_exterior',
    match: /\b(front\s*grille|radiator\s*grille|\bgrille\b|running\s*board|step\s*bar|side\s*step|tow\s*hitch|trailer\s*hitch|roof\s*rack|cross\s*bar|fender\s*flare|skid\s*plate)\b/i,
    hoursFn: () => 1.0,
    priceFn: (p) => Math.round(135 * p.price_multiplier)
  },
  {
    key: 'wheel_rim_tire',
    domain: 'wheels',
    match: /\b(alloy\s*wheel|wheel\s*rim|\bwheel\b(?!.*(well|liner|bearing|hub|sensor|speed|steering|arch|flare|cap|lug|stud|cylinder))|spare\s*tire|tire\s*wheel)\b/i,
    hoursFn: () => 0.5,
    priceFn: (p) => Math.round(155 * p.price_multiplier)
  },
  {
    key: 'seat_assembly',
    domain: 'body_interior',
    match: /\b(front\s*seat|rear\s*seat|bench\s*seat|bucket\s*seat|driver\s*seat|passenger\s*seat|third\s*row\s*seat|3rd\s*row\s*seat|captain\s*chair)\b/i,
    exclude: /\b(headrest|switch|belt|buckle|trim|cover|track\s*cover|handle|lever|knob|bracket|heater\s*switch|belt\s*retractor)\b/i,
    hoursFn: () => 1.25,
    priceFn: (p) => Math.round(225 * p.price_multiplier)
  },
  {
    key: 'center_console_door_panel',
    domain: 'body_interior',
    match: /\b(center\s*console|floor\s*console|overhead\s*console|door\s*panel|door\s*trim\s*panel|door\s*card|glove\s*box|cargo\s*cover|tonneau\s*cover|headliner|carpet)\b/i,
    exclude: /\b(lid|latch|cup\s*holder|switch|bezel|trim\s*piece)\b/i,
    hoursFn: () => 1.0,
    priceFn: (p) => Math.round(125 * p.price_multiplier)
  },
  {
    key: 'hvac_climate_control_shifter',
    domain: 'body_interior',
    match: /\b(climate\s*control|hvac\s*control|a\/?c\s*control|heater\s*control|shifter\s*assembly|gear\s*shifter|shift\s*lever|steering\s*wheel(?!.*airbag)|pedal\s*assembly|accelerator\s*pedal|brake\s*pedal)\b/i,
    hoursFn: () => 0.75,
    priceFn: (p) => Math.round(95 * p.price_multiplier)
  },
  {
    key: 'switch_handle_trim_interior',
    domain: 'bolt_on',
    match: /\b(switch|window\s*switch|master\s*switch|door\s*handle|sun\s*visor|headrest|cup\s*holder|ashtray|vent|air\s*vent|bezel|trim|molding|emblem|badge|speaker|tweeter|subwoofer|antenna|wiper\s*arm|reservoir|overflow\s*tank|washer\s*tank|air\s*box|air\s*cleaner|intake\s*duct|engine\s*cover|battery\s*tray|jack|lug\s*wrench|mud\s*flap|splash\s*guard|fender\s*liner|weatherstrip|seal|hose|pipe|tube|bracket|mount|hinge|strut\s*lift|lift\s*support|cap|knob|lever|panel|cover|plate|latch|lock|relay|module|sensor)\b/i,
    hoursFn: () => 0.5,
    priceFn: (p) => Math.round(52 * p.price_multiplier)
  }
];

function matchComponentSpec(item = {}) {
  const titleStr = String(item.title || item.part_name || '').trim();
  const catStr = String(item.category || item.product_type || '').trim();
  const matchesRule = (r, txt) => r.match.test(txt) && (!r.exclude || !r.exclude.test(txt));
  return (
    COMPONENT_SPECS.find((r) => matchesRule(r, titleStr)) ||
    COMPONENT_SPECS.find((r) => matchesRule(r, `${titleStr} ${catStr}`)) ||
    null
  );
}

/* ==================== ITEM-SPECIFIC BOOK LABOR CALCULATOR ==================== */
function computeItemSpecificBookLabor(item = {}, laborRateInput = SHOP_LABOR_RATE_STANDARD) {
  const skuUpper = String(item.sku || '').trim().toUpperCase();
  const rate = Number(laborRateInput || SHOP_LABOR_RATE_STANDARD) || SHOP_LABOR_RATE_STANDARD;
  const override = CANONICAL_ITEM_OVERRIDES[skuUpper];
  if (override) {
    const hours = override.install_labor_hours;
    const laborCost = round2(hours * rate);
    return {
      tier: 'canonical_verified_override',
      domain: 'powertrain',
      component_key: 'complete_engine',
      vehicle_profile: '2010_toyota_tundra_57_v8',
      hours,
      range: `${Math.max(0.5, hours - 1).toFixed(1)}–${(hours + 1.5).toFixed(1)} hrs`,
      rate,
      labor_cost: laborCost,
      is_major_drivetrain: true,
      labor_source: 'verified_item_override',
      label: `Est. ${hours.toFixed(1)} book hrs certified bay labor @ $${rate.toFixed(2)}/hr ($${laborCost.toFixed(2)})`
    };
  }

  const profile = resolveVehiclePlatformProfile(item);
  const titleStr = String(item.title || item.part_name || '').trim();
  const spec = matchComponentSpec(item);

  let hours = 0;
  let domain = 'bolt_on';
  let compKey = 'inferred_by_weight_and_category';

  if (spec) {
    hours = normalizeBookHours(spec.hoursFn(profile, titleStr));
    domain = spec.domain;
    compKey = spec.key;
  } else {
    // Derive from exact physical mass & category complexity (never a flat 1.5 hr / 12 hr constant)
    const w = Number(item.weight_lbs || 0);
    const catLower = String(item.category || '').toLowerCase();
    if (/engine|powertrain/.test(catLower) && w >= 180) {
      hours = profile.engine_rr_hours;
      domain = 'powertrain';
      compKey = 'heavy_engine_component';
    } else if (/transmission|drivetrain/.test(catLower) && w >= 80) {
      hours = profile.trans_rr_hours;
      domain = 'powertrain';
      compKey = 'heavy_drivetrain_component';
    } else if (/suspension|steering|axle|chassis|brake/.test(catLower)) {
      hours = w >= 35 ? 2.5 : 1.5;
      domain = 'chassis';
      compKey = 'chassis_component';
    } else if (/body|exterior|bumper|door|hood|fender/.test(catLower)) {
      hours = w >= 35 ? 2.25 : 1.0;
      domain = 'body_exterior';
      compKey = 'exterior_body_component';
    } else if (/ecu|computer|module|electronic|ignition|lighting/.test(catLower)) {
      hours = 1.0;
      domain = 'electronics';
      compKey = 'electrical_component';
    } else if (w >= 50) {
      hours = 2.25;
      domain = 'body_exterior';
    } else if (w >= 20) {
      hours = 1.25;
      domain = 'chassis';
    } else if (w >= 8) {
      hours = 0.75;
      domain = 'bolt_on';
    } else {
      hours = 0.5;
      domain = 'bolt_on';
    }
  }

  const laborCost = round2(hours * rate);
  const lo = Math.max(0.25, normalizeBookHours(hours * 0.85));
  const hi = normalizeBookHours(hours * 1.15);
  const isMajor = domain === 'powertrain' || domain === 'drivetrain' || hours >= 3.5;

  return {
    tier: compKey,
    domain,
    component_key: compKey,
    vehicle_profile: profile.key,
    hours,
    range: lo === hi ? `${hours.toFixed(2)} hrs` : `${lo.toFixed(1)}–${hi.toFixed(1)} hrs`,
    rate,
    labor_cost: laborCost,
    is_major_drivetrain: isMajor,
    labor_source: `book_time_${profile.key}_${compKey}`,
    label: `Est. ${hours.toFixed(hours % 1 === 0 ? 1 : 2)} book hrs certified bay labor @ $${rate.toFixed(2)}/hr ($${laborCost.toFixed(2)})`
  };
}

/* ==================== ITEM-SPECIFIC MARKET & CONDITION PRICING ==================== */
function computeItemSpecificMarketPricing(item = {}) {
  const skuUpper = String(item.sku || '').trim().toUpperCase();
  const override = CANONICAL_ITEM_OVERRIDES[skuUpper];
  const condGrade = detectConditionGrade(item);

  if (override) {
    return {
      price: override.price_we_pull,
      condition_grade: override.condition_grade,
      pricing_source: 'verified_item_override',
      is_core: override.condition_grade === 'core_rebuildable'
    };
  }

  const profile = resolveVehiclePlatformProfile(item);
  const titleStr = String(item.title || item.part_name || '').trim();
  const spec = matchComponentSpec(item);

  let marketPrice = 0;
  if (spec) {
    marketPrice = Number(spec.priceFn(profile, condGrade, titleStr) || 0);
  } else {
    const w = Number(item.weight_lbs || 0);
    const baseEst = w >= 80 ? 320 : w >= 35 ? 165 : w >= 15 ? 95 : w >= 5 ? 65 : 45;
    marketPrice = Math.round(baseEst * profile.price_multiplier);
  }

  if (condGrade === 'core_rebuildable' && (!spec || spec.key !== 'complete_engine')) {
    marketPrice = Math.max(25, Math.round(marketPrice * 0.50));
  } else if (condGrade === 'new_oem') {
    marketPrice = Math.round(marketPrice * 1.35);
  }

  // If the item already carries a real verified non-zero price (> $0), preserve it unless it's a core priced like a full runner
  const existingPrice = Number(item.price_we_pull || 0);
  const keepExisting =
    existingPrice > 0 &&
    !(condGrade === 'core_rebuildable' && existingPrice >= profile.engine_runner_market * 0.9);

  return {
    price: round2(keepExisting ? existingPrice : Math.max(20, marketPrice)),
    suggested_market_price: round2(Math.max(20, marketPrice)),
    condition_grade: condGrade,
    pricing_source: keepExisting ? 'existing_verified_catalog_price' : `market_model_${profile.key}_${spec?.key || 'component'}`,
    is_core: condGrade === 'core_rebuildable'
  };
}

/* ==================== ITEM-SPECIFIC CONDITION-EDITED BAY INSTALLATION DISCLAIMER ==================== */
function buildItemSpecificBayInstallDisclaimer(item = {}, quote = {}) {
  const skuUpper = String(item.sku || '').trim().toUpperCase();
  if (CANONICAL_ITEM_OVERRIDES[skuUpper]?.bay_install_disclaimer && !quote.forceRebuild) {
    return CANONICAL_ITEM_OVERRIDES[skuUpper].bay_install_disclaimer;
  }

  const condGrade = quote.condition_grade || detectConditionGrade(item);
  const rate = round2(quote.labor_rate || SHOP_LABOR_RATE_STANDARD);
  const hours = Number(quote.labor_hours || item.install_labor_hours || 0);
  const partPrice = round2(quote.part_price ?? item.price_we_pull ?? 0);
  const bayLabor = round2(quote.bay_install_labor ?? (hours * rate));
  const bayTotal = round2(quote.bay_install_total ?? (partPrice + bayLabor));
  const vehicleLabel =
    [item.fitment_years, item.fitment_make, item.fitment_model, item.fitment_engine]
      .map((s) => String(s || '').trim())
      .filter(Boolean)
      .join(' ') || 'your verified vehicle';
  const spec = matchComponentSpec(item);
  const domain = quote.domain || spec?.domain || 'bolt_on';

  const hoursFmt = Number.isInteger(hours) ? hours.toFixed(1) : Number(hours).toFixed(2).replace(/0$/, '');
  const quoteHeader = `Optional Certified Bay Installation Estimate (University Place, WA 98467): ${hoursFmt} book hrs x $${rate.toFixed(2)}/hr = $${bayLabor.toFixed(2)} labor + $${partPrice.toFixed(2)} part = $${bayTotal.toFixed(2)} estimated installed base.`;

  if (condGrade === 'core_rebuildable') {
    return `${quoteHeader} CORE INSTALLATION DISCLAIMER: This ${vehicleLabel} assembly is sold as a Rebuildable OEM Core (not a guaranteed turn-key runner). Shop installation warranty activation requires pre-install teardown/inspection, rebuild or gasket/seal refresh, fluids/filters, and transfer of recipient-vehicle-specific ancillaries & sensors (billed separately as needed; final written estimate confirmed prior to bay work).`;
  }
  if (domain === 'powertrain' || domain === 'drivetrain') {
    return `${quoteHeader} POWERTRAIN/DRIVETRAIN DISCLAIMER: Estimate covers standard R&R book labor for ${vehicleLabel}; fresh OEM fluids, gaskets/seals, mounting hardware, transfer of vehicle-specific brackets/sensors, and post-install scan calibration or road-test adjustments are billed separately if required (final written estimate confirmed after lift inspection prior to bay work).`;
  }
  if (domain === 'electronics_programmed' || domain === 'brakes_electronic') {
    return `${quoteHeader} ELECTRONIC / CALIBRATION DISCLAIMER: Estimate covers physical R&R book labor for ${vehicleLabel}; OEM scan-tool initialization, VIN flashing, immobilizer/key coding, brake bleed, or steering/idle relearn procedures are billed separately when required by vehicle (final written estimate confirmed prior to bay work).`;
  }
  if (domain === 'chassis' || domain === 'brakes' || domain === 'hvac' || domain === 'cooling') {
    return `${quoteHeader} SHOP BAY DISCLAIMER: Estimate covers standard book labor for ${vehicleLabel}; required shop fluids/refrigerant recharge, brake bleed, wheel alignment, and rusted/seized Pacific Northwest fastener extraction are billed separately only if needed (final written estimate confirmed on lift prior to bay work).`;
  }
  if (domain === 'body_exterior' || domain === 'body_glass') {
    return `${quoteHeader} BODY / FITMENT DISCLAIMER: Estimate covers bolt-on R&R and hardware/trim transfer for ${vehicleLabel}; paint matching, body-work straightening, glass urethane/ADAS recalibration, or broken single-use clips are billed separately if needed (final written estimate confirmed prior to bay work).`;
  }
  return `${quoteHeader} BAY INSTALLATION DISCLAIMER: Estimate covers standard book labor for this Tested Used OEM component on ${vehicleLabel}; shop supplies, single-use clips/gaskets, or diagnostic/programming labor are billed separately only if needed (final written estimate confirmed prior to bay work).`;
}

function stripBayInstallBlocks(text = '') {
  return String(text || '')
    .replace(/\n*\s*Optional\s+Certified\s+Bay\s+Installation\s+Estimate[\s\S]*?(?=\n\nNote:\s*Secondary\s+image|\n*$)/gi, '')
    .replace(/\n*\s*Optional\s+Certified\s+Shop\s+Installation\s+in\s+University\s+Place[^.\n]*\.\s*/gi, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function ensureBayInstallDisclaimerInDescription(text = '', item = {}, quote = {}) {
  // Locked rule #10 (Dec 24, 2026): core-only items NEVER carry an install
  // estimate/disclaimer in their description. Previously this function
  // appended the canonical override's install disclaimer even for cores —
  // one of the paths that kept resurrecting Item #1's $5,149.80 block.
  const isCore =
    quote.is_core === true ||
    quote.condition_grade === 'core_rebuildable' ||
    detectConditionGrade(item) === 'core_rebuildable';
  if (isCore) return stripBayInstallBlocks(text);
  const disclaimer = quote.bay_install_disclaimer || item.bay_install_disclaimer || buildItemSpecificBayInstallDisclaimer(item, quote);
  if (!disclaimer) return String(text || '').trim();
  const baseCleaned = stripBayInstallBlocks(text);
  // Keep Universal Stock Photo Disclosure cleanly at the very end if present
  const discMatch = baseCleaned.match(/(\n*Note:\s*Secondary\s+image\s*\(\s*Photo\s*2\s*\)[\s\S]*)$/i);
  if (discMatch) {
    const before = baseCleaned.slice(0, discMatch.index).trim();
    const after = discMatch[1].trim();
    return [before, disclaimer, after].filter(Boolean).join('\n\n');
  }
  return baseCleaned ? `${baseCleaned}\n\n${disclaimer}` : disclaimer;
}

function renderBayInstallHtmlBlock(quote = {}) {
  if (!quote || !quote.bay_install_disclaimer || Number(quote.labor_hours || 0) <= 0) return '';
  // Locked rule #10 (Dec 24, 2026): no install-estimate block for core-only
  // items, on any surface — including Shopify pushes, whose rendered HTML
  // previously re-appended Item #1's $5,149.80 block to Shopify itself.
  if (quote.is_core === true || quote.condition_grade === 'core_rebuildable') return '';
  const hoursFmt = Number.isInteger(Number(quote.labor_hours))
    ? Number(quote.labor_hours).toFixed(1)
    : Number(quote.labor_hours).toFixed(2).replace(/0$/, '');
  const isCore = quote.condition_grade === 'core_rebuildable';
  const esc = (s) =>
    String(s || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  return `<div style="margin-top:12px;padding:10px 12px;background:${isCore ? '#fffbeb' : '#eff6ff'};border:1px solid ${isCore ? '#f59e0b' : '#bfdbfe'};border-left:4px solid ${isCore ? '#d97706' : '#2563eb'};border-radius:6px;font-size:13px;color:#1e293b;line-height:1.5;">
  <div style="font-weight:700;color:${isCore ? '#92400e' : '#1e3a8a'};margin-bottom:4px;">Certified Shop Bay Installation Estimate — $${Number(quote.bay_install_total || 0).toFixed(2)} Total Installed (${hoursFmt} book hrs &times; $${Number(quote.labor_rate || SHOP_LABOR_RATE_STANDARD).toFixed(2)}/hr = $${Number(quote.bay_install_labor || 0).toFixed(2)} labor + $${Number(quote.part_price || 0).toFixed(2)} ${isCore ? 'core' : 'part'})</div>
  <div style="font-size:12.5px;color:#334155;">${esc(quote.bay_install_disclaimer)}</div>
</div>`;
}

/* ==================== UNIFIED CANONICAL PRICING & LABOR RESOLVER ==================== */
function resolveCanonicalPricingAndLabor(item = {}, settings = {}) {
  const rate = Number(settings?.labor_rate_hourly || settings?.shop_labor_rate || SHOP_LABOR_RATE_STANDARD) || SHOP_LABOR_RATE_STANDARD;
  const skuUpper = String(item.sku || '').trim().toUpperCase();
  const override = CANONICAL_ITEM_OVERRIDES[skuUpper];

  const pricing = computeItemSpecificMarketPricing(item);
  const book = computeItemSpecificBookLabor(item, rate);

  const partPrice = override ? override.price_we_pull : pricing.price;
  const rawStoredHours = Number(item.install_labor_hours || 0);
  // Treat legacy flat 1.5 hr / 12.0 hr placeholders as stale unless explicitly verified by staff!
  const isVerified = Number(item.pricing_labor_verified || 0) === 1;
  const laborHours = override
    ? override.install_labor_hours
    : (isVerified && rawStoredHours > 0 ? normalizeBookHours(rawStoredHours) : book.hours);

  const bayInstallLabor = round2(laborHours * rate);
  const bayInstallTotal = round2(partPrice + bayInstallLabor);
  const conditionGrade = override ? override.condition_grade : pricing.condition_grade;

  const disclaimer =
    (override ? override.bay_install_disclaimer : null) ||
    (isVerified && String(item.bay_install_disclaimer || '').trim().length >= 30
      ? String(item.bay_install_disclaimer).trim()
      : buildItemSpecificBayInstallDisclaimer(item, {
          condition_grade: conditionGrade,
          part_price: partPrice,
          labor_hours: laborHours,
          labor_rate: rate,
          bay_install_labor: bayInstallLabor,
          bay_install_total: bayInstallTotal,
          domain: book.domain
        }));

  return {
    part_price: partPrice,
    labor_hours: laborHours,
    labor_rate: round2(rate),
    bay_install_labor: bayInstallLabor,
    bay_install_total: bayInstallTotal,
    bay_install_disclaimer: disclaimer,
    condition_grade: conditionGrade,
    is_core: conditionGrade === 'core_rebuildable',
    pricing_source: pricing.pricing_source,
    labor_source: book.labor_source,
    domain: book.domain,
    override: override || null
  };
}

module.exports = {
  SHOP_LABOR_RATE_STANDARD,
  CANONICAL_ITEM_OVERRIDES,
  detectConditionGrade,
  resolveVehiclePlatformProfile,
  computeItemSpecificBookLabor,
  computeItemSpecificMarketPricing,
  buildItemSpecificBayInstallDisclaimer,
  stripBayInstallBlocks,
  ensureBayInstallDisclaimerInDescription,
  renderBayInstallHtmlBlock,
  resolveCanonicalPricingAndLabor
};
