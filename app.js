(function () {
  const DATA = window.SMART_H2_DATA;
  const { summary, mlp, presets_24h, annual } = DATA;
  const SIM = summary.simulations;
  const last = {}; // dernier état calculé, repris dans le rapport Word
  const NH3_SHARE = SIM.pilot_rule.h2_to_nh3_pct / 100;
  const NH3_PER_H2 = summary.h2_spec.nh3_per_h2_t;
  const EMBODIED = summary.h2_spec.embodied_t_per_t_nh3;
  const PV = summary.pv_spec;
  const WIND = summary.wind_spec;
  const H2 = summary.h2_spec;

  // Etat courant
  const state = {
    preset: "gabes_pilot",
    G: 900,
    T_amb: 32,
    V_wind: 7.5,
    pvCap: 8.0,
    windCap: 0.0,
    elecCap: 5.0,
    tcellIV: 45,
    gIV: 1000,
    windPhys: 9.0,
    dayKey: "gabes_ete",
    cloudPct: 0,
    cbamPrice: 85,
    nh3Target: 1500,
  };

  // --- FONCTIONS PHYSIQUES EXACTES ---
  function calcTcell(G, Tamb, V) {
    const cool = Math.min(1.08, Math.max(0.78, 1.0 - 0.025 * (V - 1.0)));
    return Tamb + ((PV.NOCT - 20.0) / 800.0) * G * cool;
  }

  function calcPvMW(capMW, G, Tamb, V, dust = H2.soiling_dust_avg) {
    const Tc = calcTcell(G, Tamb, V);
    const Pdc = Math.max(0, capMW * (G / 1000.0) * (1.0 + PV.delta_p * (Tc - 25.0)));
    return Pdc * (1.0 - dust) * H2.inv_eff * (1.0 - H2.line_loss_18km);
  }

  function calcWindMW(capMW, V) {
    if (capMW <= 0 || V < WIND.v_cut_in || V > WIND.v_cut_out) return 0;
    if (V >= WIND.v_rated) return capMW;
    return capMW * ((Math.pow(V, 3) - Math.pow(WIND.v_cut_in, 3)) / (Math.pow(WIND.v_rated, 3) - Math.pow(WIND.v_cut_in, 3)));
  }

  // --- INFERENCE RESEAU DE NEURONES MLP (Poids Scikit-Learn exportés) ---
  function mlpPredict(hour, dayIdx, G, Tamb, Vwind, dust) {
    const x = [
      Math.sin((2 * Math.PI * hour) / 24),
      Math.cos((2 * Math.PI * hour) / 24),
      Math.sin((2 * Math.PI * dayIdx) / 365),
      Math.cos((2 * Math.PI * dayIdx) / 365),
      G / 1000.0,
      Tamb / 50.0,
      Vwind / 25.0,
      dust * 10.0,
    ];
    let a = x.map((v, i) => (v - mlp.scaler_mean[i]) / mlp.scaler_scale[i]);
    for (let l = 0; l < mlp.coefs.length; l++) {
      const W = mlp.coefs[l];
      const b = mlp.intercepts[l];
      const out = new Array(b.length).fill(0);
      for (let j = 0; j < b.length; j++) {
        let sum = b[j];
        for (let i = 0; i < a.length; i++) sum += a[i] * W[i][j];
        // ReLU sur couches cachées, linéaire en sortie
        out[j] = l < mlp.coefs.length - 1 ? Math.max(0, sum) : Math.max(0, Math.min(1, sum));
      }
      a = out;
    }
    return { pvNorm: a[0], windNorm: a[1] };
  }

  // --- UTILITAIRE DESSIN GRAPHIQUES CANVAS ---
  function drawAxes(ctx, w, h, pad, xLabel, yLabel, xMin, xMax, yMin, yMax, title, catMode = false) {
    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = "#071a18";
    ctx.fillRect(0, 0, w, h);

    const pw = w - pad.l - pad.r;
    const ph = h - pad.t - pad.b;

    // Grille
    ctx.strokeStyle = "#163d39";
    ctx.lineWidth = 1;
    ctx.font = "11px Segoe UI, sans-serif";
    ctx.fillStyle = "#99c2bd";
    for (let i = 0; i <= 5; i++) {
      const y = pad.t + (ph * i) / 5;
      ctx.beginPath();
      ctx.moveTo(pad.l, y);
      ctx.lineTo(w - pad.r, y);
      ctx.stroke();
      const val = yMax - ((yMax - yMin) * i) / 5;
      ctx.textAlign = "right";
      ctx.fillText(val.toFixed(yMax < 15 ? 1 : 0), pad.l - 6, y + 4);
    }
    for (let i = 0; i <= 5 && !catMode; i++) {
      const x = pad.l + (pw * i) / 5;
      ctx.beginPath();
      ctx.moveTo(x, pad.t);
      ctx.lineTo(x, h - pad.b);
      ctx.stroke();
      const val = xMin + ((xMax - xMin) * i) / 5;
      ctx.textAlign = "center";
      ctx.fillText(val.toFixed(0), x, h - pad.b + 16);
    }

    // Titre & labels
    ctx.fillStyle = "#ecfdf5";
    ctx.font = "bold 12.5px Segoe UI, sans-serif";
    ctx.textAlign = "left";
    ctx.fillText(title, pad.l, 18);

    ctx.fillStyle = "#99c2bd";
    ctx.font = "11px Segoe UI, sans-serif";
    ctx.textAlign = "center";
    if (!catMode) ctx.fillText(xLabel, pad.l + pw / 2, h - 6);

    ctx.save();
    ctx.translate(14, pad.t + ph / 2);
    ctx.rotate(-Math.PI / 2);
    ctx.fillText(yLabel, 0, 0);
    ctx.restore();

    return {
      tx: (v) => pad.l + ((v - xMin) / (xMax - xMin)) * pw,
      ty: (v) => pad.t + ph - ((v - yMin) / (yMax - yMin)) * ph,
    };
  }

  function plotLine(ctx, xs, ys, tx, ty, color, lw = 2.2, dashed = false) {
    ctx.save();
    ctx.strokeStyle = color;
    ctx.lineWidth = lw;
    if (dashed) ctx.setLineDash([6, 4]);
    ctx.beginPath();
    xs.forEach((x, i) => {
      const px = tx(x);
      const py = ty(ys[i]);
      if (i === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    });
    ctx.stroke();
    ctx.restore();
  }

  // Estimation annuelle simplifiée (sans stockage) réutilisée par l'onglet 1 et l'onglet 4
  function estimateAnnual(pvCap, windCap, elecCap, baseLoad) {
    const kwhPerKg = H2.kwh_per_kg_h2 + (H2.water_l_per_kg_h2 / 1000) * H2.desal_kwh_per_m3;
    let eAnnMWh = 0;
    for (let i = 0; i < annual.pv_norm.length; i++) {
      const pr = pvCap * annual.pv_norm[i] + windCap * annual.wind_norm[i];
      eAnnMWh += Math.min(Math.max(0, pr - baseLoad), elecCap);
    }
    const h2AnnualT = Math.max(0.0001, (eAnnMWh * 1000) / kwhPerKg / 1000);
    const capex = pvCap * 750000 + windCap * 1150000 + elecCap * 900000 + 600 * 450;
    return { h2AnnualT, lcoh: (capex * 0.1122) / (h2AnnualT * 1000) };
  }
  const pt = { pv: 8, wind: 0, elec: 5 }; // point « Votre configuration » de l'onglet 4

  // --- MISE A JOUR ONGLET 1 : JUMEAU NUMERIQUE ---
  function updateTwin() {
    const Tc = calcTcell(state.G, state.T_amb, state.V_wind);
    const pPv = calcPvMW(state.pvCap, state.G, state.T_amb, state.V_wind);
    const pWind = calcWindMW(state.windCap, state.V_wind);
    const pRen = pPv + pWind;

    const scale = state.pvCap < 0.2 ? 0.0005 / 8.0 : 1.0;
    const baseLoad = state.pvCap < 0.2 ? 0.0005 : 0.35;
    const pAvailElec = Math.max(0, pRen - baseLoad);
    const pElec = Math.min(pAvailElec, state.elecCap);
    const pCurtail = Math.max(0, pAvailElec - pElec);

    const kwhPerKg = H2.kwh_per_kg_h2 + (H2.water_l_per_kg_h2 / 1000) * H2.desal_kwh_per_m3;
    const h2Rate = (pElec * 1000.0) / kwhPerKg; // kg/h
    const nh3Rate = h2Rate * NH3_SHARE * NH3_PER_H2;
    const waterRate = (h2Rate * H2.water_l_per_kg_h2) / 1000.0; // m3/h

    const estT = estimateAnnual(state.pvCap, state.windCap, state.elecCap, baseLoad);
    const h2AnnualT = estT.h2AnnualT;
    const lcoh = estT.lcoh;
    const co2Evite = h2AnnualT * NH3_SHARE * NH3_PER_H2 * (H2.co2_grey_nh3_t_per_t - EMBODIED);

    const fmtP = (v) => (v < 0.1 ? (v * 1000).toFixed(1) + " kW" : v.toFixed(2) + " MW");

    document.getElementById("kpi-tcell").textContent = Tc.toFixed(1);
    document.getElementById("kpi-pren").textContent = fmtP(pRen);
    document.getElementById("kpi-pren-sub").textContent = `PV: ${fmtP(pPv)} | Éolien: ${fmtP(pWind)}`;
    document.getElementById("kpi-h2rate").textContent = `${h2Rate.toFixed(1)} kg/h`;
    document.getElementById("kpi-nh3rate").textContent = `≈ ${nh3Rate.toFixed(1)} kg NH₃/h (${(NH3_SHARE*100).toFixed(0)} % du H₂ → GCT)`;
    document.getElementById("kpi-water").textContent = `${waterRate.toFixed(2)} m³/h`;
    document.getElementById("kpi-lcoh").textContent = `${lcoh.toFixed(2)} €/kg (estim. annuelle)`;
    document.getElementById("kpi-co2").textContent = `${co2Evite.toFixed(0)} t CO₂e/an évitées`;

    // Synoptique SVG
    document.getElementById("svg-pv").textContent = fmtP(pPv);
    document.getElementById("svg-wind").textContent = fmtP(pWind);
    document.getElementById("svg-water").textContent = `${waterRate.toFixed(2)} m³/h`;
    document.getElementById("svg-elec").textContent = fmtP(pElec);
    document.getElementById("svg-curtail").textContent = `Surplus: ${fmtP(pCurtail)}`;
    document.getElementById("svg-h2").textContent = `${h2Rate.toFixed(1)} kg/h`;
    document.getElementById("svg-fc").textContent = `${fmtP(baseLoad)} continu`;
    document.getElementById("svg-nh3").textContent = `${nh3Rate.toFixed(1)} kg NH₃/h`;
    last.twin = { Tc, pPv, pWind, pRen, pElec, pCurtail, h2Rate, nh3Rate, waterRate, lcoh, co2Evite, h2AnnualT, baseLoad };
  }

  // --- MISE A JOUR ONGLET 2 : PHYSIQUE PV & EOLIEN ---
  function updatePhysics() {
    // 1) Courbe I(V) et P(V)
    const cv1 = document.getElementById("cv-iv");
    const ctx1 = cv1.getContext("2d");
    const pad = { l: 48, r: 22, t: 34, b: 36 };
    const map1 = drawAxes(ctx1, cv1.width, cv1.height, pad, "Tension module U (V)", "Courant I (A) / Puissance (×30 W)", 0, 43, 0, 12, "Courbes I(V) & P(V)/30 — Module 280 Wc (STC vs Actuel)");

    function computeIV(G, Tc) {
      const Isc = Math.max(0.05, PV.I_sc_stc * (G / 1000) + PV.alpha * (Tc - 25));
      const Uoc = Math.max(5, PV.U_oc_stc + 0.0257 * 60 * 1.25 * Math.log(Math.max(G, 10) / 1000) + PV.beta * (Tc - 25));
      const Ptarget = Math.max(1, PV.P_stc * (G / 1000) * (1 + PV.delta_p * (Tc - 25)));
      let bestK = 14, bestErr = 1e9;
      const Vs = [], Is = [], Ps = [];
      for (let i = 0; i <= 80; i++) Vs.push((Uoc * i) / 80);
      for (let kk = 6; kk <= 24; kk += 0.5) {
        let pmax = 0;
        for (let i = 0; i < Vs.length; i++) {
          const II = Isc * (1 - Math.exp(kk * (Vs[i] / Uoc - 1))) / (1 - Math.exp(-kk));
          pmax = Math.max(pmax, Vs[i] * II);
        }
        const err = Math.abs(pmax - Ptarget);
        if (err < bestErr) { bestErr = err; bestK = kk; }
      }
      let pmax = 0;
      for (let i = 0; i < Vs.length; i++) {
        const II = Math.max(0, Isc * (1 - Math.exp(bestK * (Vs[i] / Uoc - 1))) / (1 - Math.exp(-bestK)));
        Is.push(II);
        const PP = Vs[i] * II;
        Ps.push(PP / 30.0);
        if (PP > pmax) pmax = PP;
      }
      return { Vs, Is, Ps, pmax, Uoc, Isc };
    }

    const stc = computeIV(1000, 25);
    const cur = computeIV(state.gIV, state.tcellIV);
    plotLine(ctx1, stc.Vs, stc.Is, map1.tx, map1.ty, "#64748b", 1.8, true);
    plotLine(ctx1, cur.Vs, cur.Is, map1.tx, map1.ty, "#0ea5e9", 2.6, false);
    plotLine(ctx1, cur.Vs, cur.Ps, map1.tx, map1.ty, "#10b981", 2.6, false);

    ctx1.fillStyle = "#ecfdf5";
    ctx1.font = "11px Segoe UI";
    ctx1.textAlign = "right";
    ctx1.fillText("— I(V) Actuel  — P(V)/30 Actuel  --- I(V) STC", cv1.width - 20, 48);

    document.getElementById("iv-summary").innerHTML =
      `<strong>STC (1000 W/m², 25°C) :</strong> Pmax = 280 W (Uoc = 39,5 V, Isc = 9,71 A) &nbsp;|&nbsp; ` +
      `<strong>Actuel (${state.gIV} W/m², ${state.tcellIV}°C) :</strong> Pmax = <strong>${cur.pmax.toFixed(0)} W</strong> (Uoc = ${cur.Uoc.toFixed(1)} V, perte thermique = ${(PV.delta_p * (state.tcellIV - 25) * 100).toFixed(1)} %)`;

    last.iv = { stc, cur };
    // 2) Courbe éolienne 4 zones
    const cv2 = document.getElementById("cv-wind");
    const ctx2 = cv2.getContext("2d");
    const map2 = drawAxes(ctx2, cv2.width, cv2.height, pad, "Vitesse du vent V (m/s)", "Puissance normalisée P/Pn", 0, 28, 0, 1.2, "Courbe de puissance éolienne (4 Zones) & Point de fonctionnement");
    const vx = [], py = [];
    for (let v = 0; v <= 28; v += 0.25) {
      vx.push(v);
      py.push(calcWindMW(1.0, v));
    }
    plotLine(ctx2, vx, py, map2.tx, map2.ty, "#0ea5e9", 2.6, false);
    const pTest = calcWindMW(1.0, state.windPhys);
    ctx2.fillStyle = "#f59e0b";
    ctx2.beginPath();
    ctx2.arc(map2.tx(state.windPhys), map2.ty(pTest), 6, 0, Math.PI * 2);
    ctx2.fill();

    let zone = "Zone 1 : Arrêt (< 3 m/s)";
    if (state.windPhys >= 3 && state.windPhys < 12) zone = "Zone 2 : Cubique (P ∝ V³)";
    else if (state.windPhys >= 12 && state.windPhys <= 25) zone = "Zone 3 : Nominale (Pitch control)";
    else if (state.windPhys > 25) zone = "Zone 4 : Coupure sécurité (> 25 m/s)";

    last.wind = { v: state.windPhys, p: pTest, zone };
    document.getElementById("wind-summary").innerHTML =
      `<strong>Limite de Betz :</strong> Cp,max = 16/27 ≈ 59,3 % &nbsp;|&nbsp; <strong>Point testé (${state.windPhys} m/s) :</strong> ${(pTest * 100).toFixed(1)} % Pn → <strong>${zone}</strong>`;
  }

  // --- MISE A JOUR ONGLET 3 : IA MLP & EMS DISPATCH ---
  function updateAI() {
    const presetDay = presets_24h[state.dayKey];
    const factorCloud = 1.0 - state.cloudPct / 100.0;
    const hrs = [];
    const realRen = [], mlpRen = [];
    const socNaive = [], socAI = [];

    const pvC = state.dayKey === "tunis_fst" ? 0.01 : 8.0;
    const wC = state.dayKey === "tunis_fst" ? 0.003 : 3.0;
    const eC = state.dayKey === "tunis_fst" ? 0.008 : 5.5;
    const tankCap = state.dayKey === "tunis_fst" ? 2.5 : 800.0;
    const baseLoad = state.dayKey === "tunis_fst" ? 0.0005 : 0.35;

    let tNaive = tankCap * 0.25, tAI = tankCap * 0.45;
    const kwhPerKg = H2.kwh_per_kg_h2 + (H2.water_l_per_kg_h2 / 1000) * H2.desal_kwh_per_m3;

    for (let h = 0; h < 24; h++) {
      hrs.push(h);
      const G = presetDay.G[h] * factorCloud;
      const Tamb = presetDay.T_amb[h];
      const V10 = presetDay.V_wind[h];
      const V100 = V10 * H2.hub_shear;
      const dust = presetDay.dust[h];

      const pPvR = calcPvMW(pvC, G, Tamb, V10, dust);
      const pWR = calcWindMW(wC, V100);
      realRen.push(pPvR + pWR);

      const pred = mlpPredict(h, presetDay.day_index, G, Tamb, V10, dust);
      mlpRen.push(pred.pvNorm * pvC + pred.windNorm * wC);
    }

    for (let h = 0; h < 24; h++) {
      const pAvail = realRen[h];
      // Naïf
      if (pAvail >= baseLoad) {
        const pE = Math.min(pAvail - baseLoad, eC);
        const kg = (pE * 1000) / kwhPerKg;
        tNaive = Math.min(tankCap, tNaive + kg * 0.15);
      } else {
        const need = ((baseLoad - pAvail) * 1000) / (H2.lhv_h2_kwh_kg * H2.fc_efficiency);
        tNaive = Math.max(0, tNaive - need);
      }
      socNaive.push(tNaive);

      // EMS prédictif (utilise la sortie du modèle substitut sur les 6 prochaines heures)
      let futureMean = 0;
      const endH = Math.min(24, h + 6);
      for (let k = h; k < endH; k++) futureMean += mlpRen[k];
      futureMean /= endH - h;
      const target = tankCap * (futureMean < baseLoad * 1.4 ? 0.45 : 0.25);

      if (pAvail >= baseLoad) {
        const pRem = pAvail - baseLoad;
        const pE = pRem >= eC * 0.1 ? Math.min(pRem, eC) : 0;
        const kg = (pE * 1000) / kwhPerKg;
        const toTank = tAI < target ? Math.min(kg, tankCap - tAI) : Math.min(kg * 0.25, tankCap - tAI);
        tAI += toTank;
      } else {
        const need = ((baseLoad - pAvail) * 1000) / (H2.lhv_h2_kwh_kg * H2.fc_efficiency);
        tAI = Math.max(0, tAI - need);
      }
      socAI.push(tAI);
    }

    last.ai = { hrs, realRen, mlpRen, socNaive, socAI, tankCap, pvC, wC, eC, baseLoad };
    const cvP = document.getElementById("cv-ai-power");
    const ctxP = cvP.getContext("2d");
    const yMaxP = Math.max(1.2 * Math.max(...realRen, 0.01), 0.02);
    const pad = { l: 48, r: 20, t: 34, b: 36 };
    const mapP = drawAxes(ctxP, cvP.width, cvP.height, pad, "Heure (0–23h)", "Puissance EnR (MW)", 0, 23, 0, yMaxP, "Modèle substitut MLP vs physique (24h)");
    plotLine(ctxP, hrs, realRen, mapP.tx, mapP.ty, "#0ea5e9", 2.6, false);
    plotLine(ctxP, hrs, mlpRen, mapP.tx, mapP.ty, "#f59e0b", 2.2, true);
    ctxP.fillStyle = "#ecfdf5";
    ctxP.font = "11px Segoe UI";
    ctxP.textAlign = "right";
    ctxP.fillText("— Réel (Physique)  --- MLP substitut", cvP.width - 18, 48);

    const cvS = document.getElementById("cv-ai-soc");
    const ctxS = cvS.getContext("2d");
    const mapS = drawAxes(ctxS, cvS.width, cvS.height, pad, "Heure (0–23h)", "Stock Tampon H₂ (kg)", 0, 23, 0, tankCap * 1.1, "Gestion Tampon H₂ : Naïve vs EMS prédictif");
    plotLine(ctxS, hrs, socNaive, mapS.tx, mapS.ty, "#ef4444", 2.2, true);
    plotLine(ctxS, hrs, socAI, mapS.tx, mapS.ty, "#10b981", 2.8, false);
    ctxS.fillStyle = "#ecfdf5";
    ctxS.font = "11px Segoe UI";
    ctxS.textAlign = "right";
    ctxS.fillText("— EMS prédictif  --- Gestion naïve", cvS.width - 18, 48);

    // Table des scénarios 8760h
    const rows = [
      ["Pilote 8 MW PV (gestion naïve)", SIM.pilot_naive],
      ["Pilote 8 MW PV (règle fixe, réserve 30 %)", SIM.pilot_rule],
      ["Pilote 8 MW PV (EMS prédictif)", SIM.pilot_ai],
      ["Pilote 8 MW PV (oracle : prévision parfaite)", SIM.pilot_oracle],
      ["Hybride 8 MW PV + 3 MW éolien (EMS prédictif)", SIM.hybrid_ai],
      ["Démonstrateur FST 10 kWc + 3 kW (simulation)", SIM.fst_demo],
    ];
    document.getElementById("tbl-scenarios").innerHTML = rows
      .map(
        ([name, s]) => `<tr>
          <td><strong>${name}</strong></td>
          <td>${s.total_h2_t}</td>
          <td>${s.total_nh3_t}</td>
          <td>${s.elec_cf_pct} %</td>
          <td><span class="badge ${s.continuity_pct < 80 ? "amber" : ""}">${s.continuity_pct} %</span></td>
          <td><strong>${s.lcoh_eur_kg} €</strong></td>
          <td>${s.cbam_saved_keur} k€/an</td>
        </tr>`
      )
      .join("");
  }

  // --- MISE A JOUR ONGLET 4 : EAU, CARBONE & CBAM ---
  function updateCarbon() {
    const co2Avoided = state.nh3Target * (H2.co2_grey_nh3_t_per_t - EMBODIED);
    const cbamSavedKeur = (co2Avoided * state.cbamPrice) / 1000.0;
    last.carbon = { co2Avoided, cbamSavedKeur };
    document.getElementById("cbam-summary").innerHTML =
      `<em>Si ce NH₃ est exporté vers l'UE</em> : pour <strong>${state.nh3Target} t NH₃ vert/an</strong> à <strong>${state.cbamPrice} €/t CO₂</strong> : ` +
      `<strong>${co2Avoided.toFixed(0)} t CO₂e/an évitées</strong> → Économie de taxe MACF/CBAM = <strong>${cbamSavedKeur.toFixed(1)} k€/an</strong>.`;

    // Graphique Bilan Carbone Scopes 1-2-3
    const cvC = document.getElementById("cv-carbon");
    const ctxC = cvC.getContext("2d");
    const pad = { l: 50, r: 20, t: 34, b: 36 };
    // Émissions annuelles pour la production visée : réagit aux deux curseurs
    const grey = H2.co2_grey_nh3_t_per_t;
    const bars = [
      { label: "Ammoniac gris", val: state.nh3Target * grey, col: "#ef4444" },
      { label: "Pilote PV naïf", val: state.nh3Target * SIM.pilot_naive.co2_intensity_t_per_t_nh3, col: "#f59e0b" },
      { label: "Hybride + EMS", val: state.nh3Target * SIM.hybrid_ai.co2_intensity_t_per_t_nh3, col: "#10b981" },
    ];
    // Échelle FIXE (maximum des curseurs) : les barres montent et descendent vraiment quand on change les valeurs
    const yMaxC = 10000 * grey * 150 / 1000 * 1.1; // k€/an
    cvC.getContext("2d").clearRect(0, 0, cvC.width, cvC.height);
    drawAxes(ctxC, cvC.width, cvC.height, pad, "", "Taxe CBAM (k€/an)", 0, 3, 0, yMaxC, `Taxe CBAM annuelle si exporté vers l'UE (${state.nh3Target} t NH₃ à ${state.cbamPrice} €/t)`, true);
    const pw = cvC.width - pad.l - pad.r;
    const ph = cvC.height - pad.t - pad.b;
    bars.forEach((b, i) => {
      const bw = 74;
      const bx = pad.l + (pw / 3) * (i + 0.5) - bw / 2;
      const cost = (b.val * state.cbamPrice) / 1000;
      const bh = Math.max(2, (cost / yMaxC) * ph);
      const by = pad.t + ph - bh;
      ctxC.fillStyle = b.col;
      ctxC.fillRect(bx, by, bw, bh);
      ctxC.fillStyle = "#ffffff";
      ctxC.font = "bold 12px Segoe UI";
      ctxC.textAlign = "center";
      ctxC.fillText(`${cost.toFixed(1)} k€`, bx + bw / 2, by - 18);
      ctxC.font = "11px Segoe UI";
      ctxC.fillStyle = "#fcd34d";
      ctxC.fillText(`${b.val.toFixed(0)} t CO₂e`, bx + bw / 2, by - 5);
      ctxC.fillStyle = "#cbd5e1";
      ctxC.fillText(b.label, bx + bw / 2, cvC.height - 14);
    });

    // Graphique Trajectoire LCOH 2025-2050
    const cvR = document.getElementById("cv-roadmap");
    const ctxR = cvR.getContext("2d");
    const yrs = [2025, 2030, 2035, 2040, 2045, 2050];
    const lcohs = [4.74, 2.81, 2.26, 1.95, 1.67, 1.42];
    const est = estimateAnnual(pt.pv, pt.wind, pt.elec, 0.35);
    const myLcoh = est.lcoh;
    const txtPt = document.getElementById("lcoh-point-txt");
    if (txtPt) txtPt.innerHTML = `Votre configuration : PV ${pt.pv} MWc, éolien ${pt.wind} MW, électrolyseur ${pt.elec} MW → <strong>${est.h2AnnualT.toFixed(0)} t H₂/an</strong>, LCOH estimé <strong>${est.lcoh.toFixed(2)} €/kg</strong> (cible MIME 2030 : 2,81 €/kg).`;
    const yMaxR = Math.max(5.5, myLcoh ? Math.min(myLcoh * 1.1, 12) : 0);
    const mapR = drawAxes(ctxR, cvR.width, cvR.height, pad, "Horizon", "LCOH (€/kg H₂)", 2025, 2050, 0, yMaxR, "Trajectoire LCOH Tunisie 2025–2050 (MIME Tab. 10) vs votre configuration");
    plotLine(ctxR, yrs, lcohs, mapR.tx, mapR.ty, "#f59e0b", 3.0, false);
    yrs.forEach((y, i) => {
      ctxR.fillStyle = "#10b981";
      ctxR.beginPath();
      ctxR.arc(mapR.tx(y), mapR.ty(lcohs[i]), 5, 0, Math.PI * 2);
      ctxR.fill();
    });
    if (myLcoh) {
      ctxR.fillStyle = "#38bdf8";
      ctxR.beginPath();
      ctxR.arc(mapR.tx(2025), mapR.ty(Math.min(myLcoh, yMaxR)), 7, 0, Math.PI * 2);
      ctxR.fill();
      ctxR.font = "bold 11px Segoe UI";
      ctxR.textAlign = "left";
      ctxR.fillText(`Votre config. : ${myLcoh.toFixed(2)} €/kg`, mapR.tx(2025) + 12, mapR.ty(Math.min(myLcoh, yMaxR)) - 8);
    }
  }

  // --- ASSISTANT IA TECHNIQUE ---
  function answerAI(q) {
    const ql = q.toLowerCase();
    const Tc = calcTcell(state.G, state.T_amb, state.V_wind);
    const lossPct = Math.abs(PV.delta_p * (Tc - 25) * 100).toFixed(1);
    const pPv = calcPvMW(state.pvCap, state.G, state.T_amb, state.V_wind);
    const pWind = calcWindMW(state.windCap, state.V_wind);

    if (ql.includes("temp") || ql.includes("chaleur") || ql.includes("pv")) {
      return `À Gabès avec Tamb = ${state.T_amb}°C et G = ${state.G} W/m², la température cellule atteint <strong>${Tc.toFixed(1)}°C</strong> (NOCT = 46°C). Avec δP/P = −0,43 %/°C, cela induit une perte thermique de <strong>${lossPct} %</strong> sur la puissance crête. Le champ PV délivre actuellement <strong>${pPv.toFixed(2)} MW</strong>.`;
    }
    if (ql.includes("éolien") || ql.includes("eolien") || ql.includes("hybride") || ql.includes("lcoh") || ql.includes("betz")) {
      const h = SIM.hybrid_ai;
      const p = SIM.pilot_ai;
      return `À matériel identique (électrolyseur 5,5 MW, tampon 800 kg), ajouter 3 MW d'éolien (P ∝ V³, Cp ≤ 16/27) au parc PV de 8 MW comble en partie le creux solaire nocturne : le facteur de charge électrolyseur passe de <strong>${p.elec_cf_pct}%</strong> à <strong>${h.elec_cf_pct}%</strong>, la continuité atteint <strong>${h.continuity_pct}%</strong> et le LCOH baisse de <strong>${p.lcoh_eur_kg} €</strong> à <strong>${h.lcoh_eur_kg} €/kg H₂</strong>.`;
    }
    if (ql.includes("eau") || ql.includes("dessal") || ql.includes("hydrique")) {
      const h = SIM.hybrid_ai;
      return `La Tunisie a un stress hydrique de <strong>96 %</strong> (SDG6). La stratégie MIME impose <strong>0 % d'eau douce</strong> : l'osmose inverse à Gabès consomme seulement <strong>3,5 kWh/m³</strong> pour fournir <strong>25 L/kg H₂</strong> (soit ${h.total_water_m3} m³/an pour le scénario hybride), ce qui représente moins de <strong>0,2 %</strong> de l'énergie d'électrolyse (52,5 kWh/kg).`;
    }
    if (ql.includes("cbam") || ql.includes("macf") || ql.includes("carbone") || ql.includes("taxe")) {
      const co2 = state.nh3Target * (H2.co2_grey_nh3_t_per_t - EMBODIED);
      const eur = (co2 * state.cbamPrice) / 1000;
      return `Dès 2027, le MACF/CBAM européen taxe les importations d'ammoniac et d'engrais selon leurs émissions intégrées. Remplacer ${state.nh3Target} t/an d'ammoniac gris (2,1 t CO₂e/t) par de l'ammoniac vert à ${state.cbamPrice} €/tCO₂ économise <strong>${eur.toFixed(1)} k€/an</strong> de MACF, à condition d'exporter vers l'UE (0,08 t/t = hypothèse ACV).`;
    }
    if (ql.includes("fst") || ql.includes("paq") || ql.includes("vrr") || ql.includes("maquette")) {
      const f = SIM.fst_demo;
      return `Sur la plateforme de la <strong>FST</strong> (installations PV PAQ-Collabora & VRR, éolienne et voiture H₂ vues en cours p.10), le même simulateur à échelle 10 kWc + 3 kW donne <strong>${(f.total_h2_t * 1000).toFixed(0)} kg H₂/an</strong> (simulation, météo synthétique), une base pour une validation expérimentale en TP/PFE.`;
    }
    return `Actuellement : G=${state.G} W/m², Tamb=${state.T_amb}°C (Tcell=${Tc.toFixed(1)}°C), V=${state.V_wind} m/s → Production EnR totale = <strong>${(pPv + pWind).toFixed(2)} MW</strong>. Le modèle substitut MLP(8→24→16→2) émule la production avec <strong>R²=${summary.ai_metrics.r2_pv.toFixed(3)} (PV, test par blocs)</strong>. Résultat clé : une réserve H₂ évite les arrêts nocturnes ; la prévision n'améliore pas mesurablement une règle fixe (voir diapo Robustesse).`;
  }

  function appendChat(text, who) {
    const box = document.getElementById("chat-box");
    const div = document.createElement("div");
    div.className = `msg ${who}`;
    div.innerHTML = text;
    box.appendChild(div);
    box.scrollTop = box.scrollHeight;
  }

  // --- PRESETS & EVENT LISTENERS ---
  function applyPreset(key) {
    state.preset = key;
    document.querySelectorAll(".preset-btn").forEach((b) => b.classList.toggle("active", b.dataset.preset === key));
    if (key === "gabes_pilot") {
      Object.assign(state, { pvCap: 8.0, windCap: 0.0, elecCap: 5.0, G: 900, T_amb: 32, V_wind: 6.5, dayKey: "gabes_ete" });
      document.getElementById("mode-badge").textContent = "Pilote Gabès (8 MW PV)";
    } else if (key === "gabes_hybrid") {
      Object.assign(state, { pvCap: 8.0, windCap: 3.0, elecCap: 5.5, G: 900, T_amb: 32, V_wind: 8.5, dayKey: "gabes_ete" });
      document.getElementById("mode-badge").textContent = "Hybride Gabès (PV + Éolien)";
    } else {
      Object.assign(state, { pvCap: 0.01, windCap: 0.003, elecCap: 0.008, G: 800, T_amb: 25, V_wind: 6.0, dayKey: "tunis_fst" });
      document.getElementById("mode-badge").textContent = "Démonstrateur FST (10 kWc)";
    }
    syncSliders();
    renderAll();
  }

  function syncSliders() {
    document.getElementById("sl-g").value = state.G;
    document.getElementById("val-g").textContent = `${state.G} W/m²`;
    document.getElementById("sl-tamb").value = state.T_amb;
    document.getElementById("val-tamb").textContent = `${state.T_amb} °C`;
    document.getElementById("sl-wind").value = state.V_wind;
    document.getElementById("val-wind").textContent = `${state.V_wind} m/s`;
    document.getElementById("sl-pvcap").value = state.pvCap;
    document.getElementById("val-pvcap").textContent = state.pvCap < 0.2 ? `${(state.pvCap * 1000).toFixed(0)} kWc` : `${state.pvCap.toFixed(1)} MWc`;
    document.getElementById("sl-windcap").value = state.windCap;
    document.getElementById("val-windcap").textContent = state.windCap < 0.1 && state.windCap > 0 ? `${(state.windCap * 1000).toFixed(0)} kW` : `${state.windCap.toFixed(1)} MW`;
    document.getElementById("sl-eleccap").value = state.elecCap;
    document.getElementById("val-eleccap").textContent = state.elecCap < 0.1 ? `${(state.elecCap * 1000).toFixed(0)} kW` : `${state.elecCap.toFixed(1)} MW`;
    document.getElementById("sel-day").value = state.dayKey;
  }

  function renderAll() {
    updateTwin();
    updatePhysics();
    updateAI();
    updateCarbon();
  }

  // Tabs
  document.querySelectorAll(".tab-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".tab-btn").forEach((b) => b.classList.remove("active"));
      document.querySelectorAll(".tab-panel").forEach((p) => p.classList.remove("active"));
      btn.classList.add("active");
      document.getElementById(btn.dataset.tab).classList.add("active");
      renderAll();
    });
  });

  document.querySelectorAll(".preset-btn").forEach((b) => b.addEventListener("click", () => applyPreset(b.dataset.preset)));

  const bindRange = (id, key, labelId, fmt) => {
    document.getElementById(id).addEventListener("input", (e) => {
      state[key] = parseFloat(e.target.value);
      document.getElementById(labelId).textContent = fmt(state[key]);
      renderAll();
    });
  };

  bindRange("sl-g", "G", "val-g", (v) => `${v} W/m²`);
  bindRange("sl-tamb", "T_amb", "val-tamb", (v) => `${v} °C`);
  bindRange("sl-wind", "V_wind", "val-wind", (v) => `${v} m/s`);
  bindRange("sl-pvcap", "pvCap", "val-pvcap", (v) => `${v.toFixed(1)} MWc`);
  bindRange("sl-windcap", "windCap", "val-windcap", (v) => `${v.toFixed(1)} MW`);
  bindRange("sl-eleccap", "elecCap", "val-eleccap", (v) => `${v.toFixed(1)} MW`);
  bindRange("sl-tcell-iv", "tcellIV", "val-tcell-iv", (v) => `${v} °C`);
  bindRange("sl-g-iv", "gIV", "val-g-iv", (v) => `${v} W/m²`);
  bindRange("sl-wind-phys", "windPhys", "val-wind-phys", (v) => `${v} m/s`);
  bindRange("sl-cloud", "cloudPct", "val-cloud", (v) => `${v} %`);
  bindRange("sl-cbam-price", "cbamPrice", "val-cbam-price", (v) => `${v} €/t CO₂`);
  bindRange("sl-nh3-target", "nh3Target", "val-nh3-target", (v) => `${v} t/an`);

  document.getElementById("sel-day").addEventListener("change", (e) => {
    state.dayKey = e.target.value;
    updateAI();
  });

  // Chat
  const sendMsg = () => {
    const inp = document.getElementById("chat-input");
    const q = inp.value.trim();
    if (!q) return;
    appendChat(q, "user");
    inp.value = "";
    setTimeout(() => appendChat(answerAI(q), "bot"), 180);
  };
  document.getElementById("chat-send").addEventListener("click", sendMsg);
  document.getElementById("chat-input").addEventListener("keydown", (e) => { if (e.key === "Enter") sendMsg(); });
  document.querySelectorAll(".pill").forEach((p) =>
    p.addEventListener("click", () => {
      appendChat(p.dataset.q, "user");
      setTimeout(() => appendChat(answerAI(p.dataset.q), "bot"), 150);
    })
  );

  // Exports
  function downloadFile(filename, content, mime) {
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    a.click();
    URL.revokeObjectURL(url);
  }

  document.getElementById("btn-export-csv").addEventListener("click", () => {
    const d = presets_24h[state.dayKey];
    let csv = "Heure,GHI_Wm2,Tamb_C,Vent10m_ms,PV_MW_estime,MLP_PV_norm\n";
    for (let h = 0; h < 24; h++) {
      const pPv = calcPvMW(state.pvCap, d.G[h], d.T_amb[h], d.V_wind[h], d.dust[h]);
      const pred = mlpPredict(h, d.day_index, d.G[h], d.T_amb[h], d.V_wind[h], d.dust[h]);
      csv += `${h},${d.G[h]},${d.T_amb[h]},${d.V_wind[h]},${pPv.toFixed(4)},${pred.pvNorm.toFixed(4)}\n`;
    }
    downloadFile(`simulation_h2_${state.dayKey}.csv`, csv, "text/csv;charset=utf-8");
  });

  const f1 = (v, n = 1) => Number(v).toFixed(n);
  const fmtMW = (v) => (v < 0.1 ? f1(v * 1000, 1) + " kW" : f1(v, 2) + " MW");
  const canvasImg = (id) => { const c = document.getElementById(id); return { url: c.toDataURL("image/png"), w: c.width, h: c.height }; };

  function buildReport() {
    renderAll();
    const d = new MiniDocx();
    const t = last.twin, iv = last.iv, w = last.wind, a = last.ai, cb = last.carbon;
    const dayLabel = document.getElementById("sel-day").selectedOptions[0].textContent;
    const today = new Date().toLocaleDateString("fr-FR");
    d.title("Smart H₂-Tunisia — Rapport de simulation", "Hazem AZIZI — MR2 EEA, FST — " + today);
    d.p("Ce rapport est généré automatiquement à partir des paramètres que vous avez réglés dans le simulateur au moment de l'export. Il change donc avec vos réglages. Météo synthétique, modèle de conception (pas une mesure).", { i: 1, color: "475569" });

    d.h1("1. Paramètres choisis");
    d.table(["Paramètre", "Valeur"], [
      ["Irradiance G", state.G + " W/m²"], ["Température ambiante", state.T_amb + " °C"], ["Vitesse du vent (10 m)", state.V_wind + " m/s"],
      ["Parc PV", f1(state.pvCap, 2) + " MWc"], ["Parc éolien", f1(state.windCap, 2) + " MW"], ["Électrolyseur", f1(state.elecCap, 2) + " MW"],
    ], [5200, 4300]);

    d.h1("2. Point de fonctionnement instantané");
    d.table(["Grandeur", "Résultat"], [
      ["Température de cellule", f1(t.Tc) + " °C"], ["Puissance PV", fmtMW(t.pPv)], ["Puissance éolienne", fmtMW(t.pWind)], ["Puissance EnR totale", fmtMW(t.pRen)],
      ["Puissance à l'électrolyseur", fmtMW(t.pElec)], ["Surplus (écrêté)", fmtMW(t.pCurtail)], ["Débit H₂", f1(t.h2Rate) + " kg/h"], ["Débit NH₃", f1(t.nh3Rate) + " kg/h"],
      ["Eau de mer dessalée", f1(t.waterRate, 2) + " m³/h"],
    ], [5200, 4300]);
    const lossPct = Math.abs(PV.delta_p * (t.Tc - 25) * 100);
    d.p(`À G = ${state.G} W/m² et Tamb = ${state.T_amb} °C, la cellule atteint ${f1(t.Tc)} °C ; avec δP/P = −0,43 %/°C la perte thermique est d'environ ${f1(lossPct)} % sur la puissance crête. ` +
      (t.pCurtail > 0.001 ? `L'électrolyseur de ${f1(state.elecCap, 2)} MW est saturé : ${fmtMW(t.pCurtail)} sont écrêtés, un électrolyseur plus grand ou un stockage valoriserait ce surplus.` : `L'électrolyseur n'est pas saturé (${fmtMW(t.pElec)} sur ${f1(state.elecCap, 2)} MW).`) +
      (t.pRen < t.baseLoad ? ` La production est inférieure à la charge continue du GCT (${fmtMW(t.baseLoad)}) : le tampon H₂ et la pile à combustible doivent prendre le relais.` : ""));

    d.h1("3. Estimation annuelle (profil horaire synthétique, sans stockage)");
    d.table(["Grandeur", "Résultat"], [
      ["H₂ produit", f1(t.h2AnnualT, 1) + " t/an"], ["LCOH estimé", f1(t.lcoh, 2) + " €/kg"], ["CO₂e évité (vs NH₃ gris)", f1(t.co2Evite, 0) + " t/an"],
    ], [5200, 4300]);
    d.p("Estimation simplifiée : CAPEX/OPEX hypothétiques, intensité du NH₃ vert de 0,08 t CO₂/t NH₃ (hypothèse ACV). Le LCOH n'est pas monotone en PV : au-delà du dimensionnement de l'électrolyseur, la puissance supplémentaire est écrêtée.");

    d.h1("4. Physique du module PV et de l'éolienne");
    d.p(`Module 280 Wc à G = ${state.gIV} W/m² et Tcell = ${state.tcellIV} °C : Pmax = ${f1(iv.cur.pmax, 0)} W (Uoc = ${f1(iv.cur.Uoc)} V, Isc = ${f1(iv.cur.Isc, 2)} A), contre ${f1(iv.stc.pmax, 0)} W en STC.`);
    const im1 = canvasImg("cv-iv"); d.image(im1.url, im1.w, im1.h, "Figure 1 – Courbes I(V) et P(V) du module (conditions choisies vs STC)");
    d.p(`Éolien : à V = ${w.v} m/s la puissance est ${f1(w.p * 100)} % de la puissance nominale (${w.zone}). Limite de Betz : 16/27 ≈ 59,3 %.`);
    const im2 = canvasImg("cv-wind"); d.image(im2.url, im2.w, im2.h, "Figure 2 – Courbe de puissance éolienne et point de fonctionnement");

    d.h1("5. Journée type : " + dayLabel);
    const emptyN = a.socNaive.filter((v) => v < 1e-6).length, emptyA = a.socAI.filter((v) => v < 1e-6).length;
    d.p(`Matériel simulé : PV ${f1(a.pvC, 3)} MW, éolien ${f1(a.wC, 3)} MW, électrolyseur ${f1(a.eC, 3)} MW, tampon ${f1(a.tankCap, 1)} kg. Perturbation nuage/sable : ${state.cloudPct} %.`);
    d.p(`Heures avec tampon H₂ vide : ${emptyN} h en gestion naïve contre ${emptyA} h avec l'EMS prédictif. Stock minimal : ${f1(Math.min(...a.socNaive), 1)} kg (naïf) et ${f1(Math.min(...a.socAI), 1)} kg (EMS). ` +
      (emptyN > emptyA ? "L'EMS garde une réserve que la gestion naïve n'a pas." : emptyN === emptyA ? "Sur cette journée, les deux stratégies ont le même nombre d'heures à sec." : "Sur cette journée, l'EMS n'améliore pas la gestion naïve."));
    const im3 = canvasImg("cv-ai-power"); d.image(im3.url, im3.w, im3.h, "Figure 3 – Modèle substitut MLP vs physique (24 h)");
    const im4 = canvasImg("cv-ai-soc"); d.image(im4.url, im4.w, im4.h, "Figure 4 – Stock tampon H₂ : gestion naïve vs EMS prédictif");

    d.h1("6. Résultats annuels de référence (8 760 h)");
    const row = (n, r) => [n, String(r.total_h2_t), String(r.total_nh3_t), r.elec_cf_pct + " %", r.continuity_pct + " %", r.lcoh_eur_kg + " €"];
    d.table(["Configuration", "H₂ (t)", "NH₃ (t)", "Fact. charge", "Continuité", "LCOH/kg"], [
      row("Pilote 8 MW PV (naïf)", SIM.pilot_naive), row("Pilote 8 MW PV (règle fixe)", SIM.pilot_rule), row("Pilote 8 MW PV (EMS prédictif)", SIM.pilot_ai),
      row("Pilote 8 MW PV (oracle)", SIM.pilot_oracle), row("Hybride 8 MW PV + 3 MW éol.", SIM.hybrid_ai),
    ], [3100, 900, 1000, 1500, 1500, 1500]);
    d.p(`Constat : la réserve de H₂ fait passer la continuité de ${SIM.pilot_naive.continuity_pct} % à ${SIM.pilot_rule.continuity_pct} % ; la prévision ML n'apporte pas de gain mesurable (EMS prédictif ${SIM.pilot_ai.continuity_pct} %, oracle ${SIM.pilot_oracle.continuity_pct} %) ; l'hybridation PV + éolien porte le facteur de charge à ${SIM.hybrid_ai.elec_cf_pct} % et le LCOH à ${SIM.hybrid_ai.lcoh_eur_kg} €/kg.`);

    d.h1("7. Carbone et CBAM");
    d.p(`Pour ${state.nh3Target} t NH₃ vert/an et un prix du carbone de ${state.cbamPrice} €/t CO₂ : ${f1(cb.co2Avoided, 0)} t CO₂e évitées par an. Si ce NH₃ est exporté vers l'UE, l'économie de MACF/CBAM est de ${f1(cb.cbamSavedKeur, 1)} k€/an ; sans export vers l'UE, il n'y a pas d'économie CBAM.`);
    const im5 = canvasImg("cv-carbon"); d.image(im5.url, im5.w, im5.h, "Figure 5 – Taxe CBAM annuelle et émissions selon la filière");
    const im6 = canvasImg("cv-roadmap"); d.image(im6.url, im6.w, im6.h, "Figure 6 – Trajectoire LCOH Tunisie 2025–2050 (MIME, Tab. 10)");

    d.h1("8. Limites");
    d.li("Météo synthétique (non mesurée).");
    d.li("Le MLP est un émulateur de formules physiques, pas un prévisionniste.");
    d.li("LCOH avec CAPEX/OPEX simplifiés ; 0,08 t CO₂/t NH₃ = hypothèse ACV.");
    d.li("Économie CBAM valable seulement en cas d'export vers l'UE.");
    return d.blob();
  }

  function saveBlob(name, blob) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  }
  document.getElementById("btn-export-json").addEventListener("click", () => saveBlob("rapport_smart_h2_tunisia.docx", buildReport()));

  document.getElementById("btn-export-matlab").addEventListener("click", () => {
    renderAll();
    const a = last.ai, dd = presets_24h[state.dayKey], cl = 1 - state.cloudPct / 100;
    const vec = (arr, k = 4) => "[" + Array.from(arr).map((v) => Number(v).toFixed(k)).join(" ") + "]";
    const m = `% Smart H2-Tunisia — script MATLAB généré par le simulateur (journée : ${state.dayKey}, nuage/sable ${state.cloudPct} %)
% Auteur : Hazem Azizi — MR2 EEA, FST
clear; clc; close all;
h        = 0:23;
G        = ${vec(Array.from(dd.G).map((v) => v * cl), 1)};   % W/m2
Tamb     = ${vec(dd.T_amb, 1)};   % degC
V10      = ${vec(dd.V_wind, 2)};   % m/s
P_reel   = ${vec(a.realRen)};   % MW (physique)
P_mlp    = ${vec(a.mlpRen)};   % MW (modèle substitut MLP)
SOC_naif = ${vec(a.socNaive, 2)};   % kg H2
SOC_ems  = ${vec(a.socAI, 2)};   % kg H2

% Température de cellule et perte thermique du module (cours : dP/P = -0.43 %/degC, NOCT = 46 degC)
NOCT = 46; dPP = -0.0043;
Tcell = Tamb + (NOCT-20)/800 .* G;
perte = dPP .* (Tcell - 25) * 100;   % en %

figure('Name','Puissance EnR');
plot(h, P_reel, 'b-', 'LineWidth', 2); hold on; plot(h, P_mlp, 'r--', 'LineWidth', 1.5);
xlabel('Heure'); ylabel('Puissance (MW)'); legend('Physique','MLP substitut'); grid on;

figure('Name','Stock tampon H2');
plot(h, SOC_naif, 'r--', 'LineWidth', 1.5); hold on; plot(h, SOC_ems, 'g-', 'LineWidth', 2);
xlabel('Heure'); ylabel('Stock H2 (kg)'); legend('Gestion naïve','EMS prédictif'); grid on;

figure('Name','Température cellule et perte');
yyaxis left; plot(h, Tcell, 'LineWidth', 2); ylabel('Tcell (degC)');
yyaxis right; plot(h, perte, 'LineWidth', 2); ylabel('Perte thermique (%)');
xlabel('Heure'); grid on;

fprintf('Heures à tampon vide : naïf = %d, EMS = %d\\n', sum(SOC_naif < 1e-6), sum(SOC_ems < 1e-6));
`;
    saveBlob("simulation_smart_h2.m", new Blob([m], { type: "text/plain;charset=utf-8" }));
  });

  // Textes dépendants des résultats de simulation
  const setTxt = (id, t) => { const el = document.getElementById(id); if (el) el.textContent = t; };
  const am = summary.ai_metrics;
  setTxt("ai-r2", `R² PV = ${am.r2_pv.toFixed(3)} | R² éolien = ${am.r2_wind.toFixed(3)} (test par blocs de semaines)`);
  setTxt("ai-cont-comp", `${SIM.pilot_naive.continuity_pct.toFixed(1)} % → ${SIM.pilot_rule.continuity_pct.toFixed(1)} %`);
  setTxt("ai-cont-sub", `Naïf → règle fixe (≈ EMS prédictif ${SIM.pilot_ai.continuity_pct.toFixed(1)} %, oracle ${SIM.pilot_oracle.continuity_pct.toFixed(1)} %)`);
  setTxt("ai-cf-comp", `${SIM.pilot_ai.elec_cf_pct.toFixed(1)} % → ${SIM.hybrid_ai.elec_cf_pct.toFixed(1)} %`);
  setTxt("ai-lcoh-sub", `PV seul → PV + éolien, LCOH : ${SIM.pilot_ai.lcoh_eur_kg} → ${SIM.hybrid_ai.lcoh_eur_kg} €/kg H₂`);

  document.getElementById("btn-lcoh-point").addEventListener("click", () => {
    const g = (id, lo, hi, d) => { const v = parseFloat(document.getElementById(id).value); return isNaN(v) ? d : Math.min(hi, Math.max(lo, v)); };
    pt.pv = g("in-pv", 0.5, 30, 8); pt.wind = g("in-wind", 0, 15, 0); pt.elec = g("in-elec", 0.5, 20, 5);
    document.getElementById("in-pv").value = pt.pv; document.getElementById("in-wind").value = pt.wind; document.getElementById("in-elec").value = pt.elec;
    updateCarbon();
  });

  syncSliders();
  renderAll();
})();
