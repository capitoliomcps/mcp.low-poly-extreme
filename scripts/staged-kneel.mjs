// Experimental single-actor kneel and rise. Only selected by the offline stress harness.
import {isFemale} from '../web/actor-mode.js';
import {kneeLoad} from './assistance.mjs';
import {Quaternion as Q, Vector3 as V, Matrix4, MathUtils} from 'three';

const clamp = MathUtils.clamp;
const up = new V(0,1,0);
const point = p => new V().copy(p.body.translation());
const rot = p => new Q().copy(p.body.rotation()).normalize();
const keyed = actor => Object.fromEntries(actor.parts.map(p=>[p.name,p]));
const ease = (s,a,b) => MathUtils.smoothstep(s,a,b);
const inverse = q => q.clone().invert();
// Feed back horizontal mass-centre position and velocity through the ankles.
// The caller limits this torque to the loaded sole and muscle budget.
function ankleTorque(actor, bearing, normal, side, hint) {
  if (!bearing.length || !(normal>0)) return new V();
  const anchored = bearing.filter(s => actor.body.part('foot'+s).hold);
  const feet = anchored.length ? anchored : bearing;
  const base=new V(), error=new V();

  if (hint && feet.includes(hint.lead)) {
    const pLead = point(actor.body.part('foot'+hint.lead));
    const pBack = point(actor.body.part('foot'+(hint.lead==='L'?'R':'L')));
    if (feet.length === 2) base.copy(pBack).lerp(pLead, hint.weight);
    else base.copy(pLead);
    if (hint.lat) base.addScaledVector(actor.right, hint.lat);
  } else {
    for(const side of feet) base.add(point(actor.body.part('foot'+side)));
    base.divideScalar(feet.length);
  }
  for(const {body,mass} of actor.body.parts) {
    error.addScaledVector(body.worldCom(),2*mass/actor.body.mass);
    error.addScaledVector(body.linvel(),.55*mass/actor.body.mass);
  }
  // The ankle is behind the centre of the support area on the original rig.
  const fwdBias = hint?.fwd ?? -.07;
  error.addScaledVector(base,-2).addScaledVector(actor.forward, fwdBias);
  const torque = error.cross(new V(0,-normal,0));
  // When a second (unanchored, dynamic) foot is bearing load during staged rise,
  // locomotion.mjs replaces its ankle muscleTorque with supportTorque. Keep that dynamic sole flat
  // using its own stability-scaled gains (k/d) instead of letting raw roll torque invert the ankle!
  const dyn = bearing.filter(s => !actor.body.part('foot'+s).hold);
  if (hint?.riseDynFlat && dyn.length === 1 && anchored.length === 1) {
    const dSide = dyn[0];
    if (side === dSide) {
      const foot = actor.body.part('foot' + dSide);
      const shin = actor.body.part('shin' + dSide);
      if (foot?.standing && foot?.k && foot?.d) {
        const qF = rot(foot);
        if (foot._soleLevelQ == null) {
          const qSt = new Q().copy(foot.standing);
          const verts = foot.body.collider(0)?.vertices?.();
          let slope = 0;
          if (verts) {
            let toeY = Infinity, heelY = Infinity, toeX = 0, heelX = 0;
            const v = new V();
            for (let i = 0; i < verts.length; i += 3) {
              v.set(verts[i], verts[i + 1], verts[i + 2]).applyQuaternion(qSt);
              const fx = v.dot(actor.forward);
              if (fx > .04 && v.y < toeY) { toeY = v.y; toeX = fx; }
              if (fx < -.01 && v.y < heelY) { heelY = v.y; heelX = fx; }
            }
            if (toeY < Infinity && heelY < Infinity && toeX - heelX > .05) {
              slope = clamp((toeY - heelY) / (toeX - heelX), -.08, .08);
            }
          }
          foot._soleLevelQ = new Q().setFromAxisAngle(actor.right, -slope * .65).multiply(qSt);
        }
        const uE = hint.riseExt ?? 0;
        const qFlat = new Q().copy(foot.standing).slerp(foot._soleLevelQ, uE);
        const qErr = qFlat.clone().multiply(inverse(qF));
        const sv = Math.hypot(qErr.x, qErr.y, qErr.z);
        const sgnQ = qErr.w < 0 ? -1 : 1;
        const errW = sv < 1e-9 ? new V() : new V(qErr.x, qErr.y, qErr.z).multiplyScalar(2 * sgnQ * Math.atan2(sv, Math.abs(qErr.w)) / sv);
        const invF = inverse(qF);
        const errLoc = errW.clone().applyQuaternion(invF);
        const wF = new V().copy(foot.body.angvel());
        const wS = shin?.body?.angvel ? new V().copy(shin.body.angvel()) : new V();
        const rateLoc = wS.clone().sub(wF).applyQuaternion(invF);
        const kSc = .38, dSc = .85;
        const flatT = new V(
          errLoc.x * foot.k.x * kSc + rateLoc.x * foot.d.x * dSc,
          errLoc.y * foot.k.y * kSc + rateLoc.y * foot.d.y * dSc,
          errLoc.z * foot.k.z * kSc + rateLoc.z * foot.d.z * dSc,
        ).applyQuaternion(qF);
        const upF = new V(0, 1, 0).applyQuaternion(qF.clone().multiply(inverse(qFlat)));
        const flatShare = clamp((upF.y - .92) / .08, 0, 1);
        const out = flatT.addScaledVector(torque, .12 * (1 - uE) * flatShare);
        const maxYaw = .08 * normal;
        out.y = clamp(out.y, -maxYaw, maxYaw);
        return out;
      }
    }
  }
  // Resist vertical-axis twist on an anchored sole within twist-friction budget
  const refSide = feet[0];
  const shin = actor.body.part('shin'+refSide);
  const pelv = actor.body.part('pelvis');
  if (anchored.length && shin?.body?.angvel && pelv?.body?.rotation) {
    const pelvFwd = new V(0,0,1).applyQuaternion(rot(pelv)).setY(0);
    if (pelvFwd.lengthSq() > .01) {
      pelvFwd.normalize();
      const yawErr = actor.forward.clone().cross(pelvFwd).y;
      const yawVel = shin.body.angvel().y;
      torque.y = clamp(120 * yawErr + 18 * yawVel, -.06 * normal, .06 * normal);
    }
  }
  return torque;
}

// Sagittal reference relative to the anatomical frame. An attempt can fail:
// progress is always measured on the physical bodies, never from the pose timer.
function posture(actor, ref, t, rising, start, lead, state) {
  const p = keyed(actor);
  const forward = new V(0,0,1).applyQuaternion(ref.pelvis);
  forward.y=0; forward.normalize();
  const side = forward.clone().cross(up).normalize();
  const leadSign = lead === 'L' ? -1 : 1; // side points toward R (+Z)
  const frontFoot = point(p['foot' + lead]);
  const backSide = lead === 'L' ? 'R' : 'L';
  const backFoot = point(p['foot' + backSide]);
  const com = actor.com ? new V(...actor.com) : point(p.pelvis);
  const comVel = actor.velocity ? new V(...actor.velocity) : new V();
  const latErr = com.clone().sub(frontFoot).dot(side);
  const latVel = comVel.dot(side);
  const blend = rising && start.fromKneel ? ease(t, 0, .20) : ease(t, 0, .40);

  const limbRot = (absPitch, latShift = 0) => {
    const yAxis = new V()
      .addScaledVector(forward, Math.sin(absPitch))
      .addScaledVector(up, -Math.cos(absPitch))
      .addScaledVector(side, latShift)
      .normalize();
    // Both UAL legs have local +X pointing toward the actor's left.
    const xAxis = side.clone().addScaledVector(yAxis, -side.dot(yAxis)).normalize().negate();
    const zAxis = new V().crossVectors(xAxis, yAxis).normalize();
    return new Q().setFromRotationMatrix(new Matrix4().makeBasis(xAxis, yAxis, zAxis));
  };
  const anglesOf = (q) => {
    const down = new V(0, 1, 0).applyQuaternion(q);
    return {
      pitch: Math.atan2(down.dot(forward), -down.dot(up)),
      lat: down.dot(side),
    };
  };
  const standAngles = (name) => anglesOf(ref[name]);
  const worldRot = (name, pitch, roll = 0) => {
    const q = new Q().setFromAxisAngle(side, pitch);
    if (roll) q.premultiply(new Q().setFromAxisAngle(forward, roll));
    return q.multiply(ref[name]);
  };
  const baseTargets = (rising && start.fromKneel && state.lastTargets) ? state.lastTargets : start;
  const setRel = (name, qParent, qChild) => {
    const rel = inverse(qParent).multiply(qChild);
    p[name].target.copy(baseTargets[name] ?? start[name]).slerp(rel, blend);
  };
  const pelvStabilizer = (qPelvWant, rollWeight = 1, gainP = 2.8, gainR = 3.8, damp = .48, maxP = .40, maxR = .48, pitchWeight = 1) => {
    const qP = rot(p.pelvis);
    const qErr = qPelvWant.clone().multiply(inverse(qP));
    const s = Math.hypot(qErr.x, qErr.y, qErr.z);
    const sign = qErr.w < 0 ? -1 : 1;
    const errVec = s < 1e-9 ? new V() : new V(qErr.x, qErr.y, qErr.z).multiplyScalar(2 * sign * Math.atan2(s, Math.abs(qErr.w)) / s);
    const wP = p.pelvis.body.angvel ? new V().copy(p.pelvis.body.angvel()) : new V();
    const cPitch = clamp((errVec.dot(side) * gainP - wP.dot(side) * damp) * pitchWeight, -maxP, maxP);
    const cRoll = clamp((errVec.dot(forward) * gainR - wP.dot(forward) * damp) * rollWeight, -maxR, maxR);
    const ctrl = new V().addScaledVector(side, cPitch).addScaledVector(forward, cRoll);
    const mag = ctrl.length();
    if (mag < 1e-6) return new Q();
    return new Q().setFromAxisAngle(ctrl.divideScalar(mag), -mag);
  };

  if (state.halfStance == null) state.halfStance = Math.abs(backFoot.clone().sub(frontFoot).dot(side)) * .5;
  if (!state.segOff) {
    const gPitch = (a, b) => {
      const d = point(p[b]).sub(point(p[a]));
      return Math.atan2(d.dot(forward), -d.dot(up));
    };
    state.segOff = {
      thighL: anglesOf(ref.thighL).pitch - gPitch('thighL', 'shinL'),
      shinL: anglesOf(ref.shinL).pitch - gPitch('shinL', 'footL'),
      thighR: anglesOf(ref.thighR).pitch - gPitch('thighR', 'shinR'),
      shinR: anglesOf(ref.shinR).pitch - gPitch('shinR', 'footR'),
    };
  }
  const off = state.segOff;
  const stLeadT = standAngles('thigh' + lead);
  const stLeadS = standAngles('shin' + lead);
  const stBackT = standAngles('thigh' + backSide);
  const stBackS = standAngles('shin' + backSide);

  if (!rising) {
    const halfSt = state.halfStance;
    const sq = ease(t, 0, .70);
    const shift = ease(t, .15, .90);
    const tRel = state.releasedAt ?? 99;
    const tr = Math.max(0, t - tRel);
    const tuck = state.released ? ease(tr, 0, .28) : 0;
    const swing = state.released ? ease(tr, .05, .50) : 0;
    const dropRaw = state.released ? ease(tr, state.dropStart, state.dropEnd) : 0;
    const flipFoot = state.released ? ease(tr, .08, .42) : 0;
    const xferT = (state.kneeTouchAt ?? state.preXferAt) != null ? Math.max(0, t - (state.kneeTouchAt ?? state.preXferAt) - .02) : Math.max(0, tr - state.dropEnd);
    const xfer = state.released ? ease(xferT, 0, .45) : 0;
    const drop = state.dropAtTouch != null ? Math.min(1, state.dropAtTouch) : dropRaw;

    const latOverLead = state.released ? (.010 + (.050 - .010) * drop) : .005;
    const latTripod = state.thighOverhang ? Math.min(halfSt * .60, .125) : halfSt * .60;
    const latPostShift = latOverLead * (1 - xfer) + latTripod * xfer;
    const wantLat = -leadSign * (halfSt * (1 - shift) + latPostShift * shift);
    const cpErr = (latErr - wantLat) + .36 * latVel;
    const latCtrl = clamp(.55 * cpErr, -.11, .11);

    const pelvRoll = (clamp(-.22 * cpErr, -.06, .06) - leadSign * .03 * drop) * (1 - .6 * xfer);
    const lean = (.28 * sq + .04 * drop) * (1 - xfer) + .28 * xfer;

    const curLeadT = anglesOf(rot(p['thigh' + lead])).pitch;
    const rollFade = state.thighOverhang ? .40 : .55;
    const rollW = clamp(Math.cos(curLeadT), .12, 1) * (1 - rollFade * xfer);
    const pitchFade = state.thighOverhang ? .25 : .45;
    const pitchW = (1 - .50 * drop) * (1 - pitchFade * xfer);
    const qPelvWant = worldRot('pelvis', -lean, pelvRoll);
    const qStab = pelvStabilizer(qPelvWant, rollW, 3.0, 3.6, .62, .35, .40, pitchW);
    const qAbd = worldRot('abdomen', -lean * .64, 0);
    const qThx = worldRot('thorax', -lean, 0);
    const qNeck = worldRot('neck', -lean * .58, 0);
    setRel('abdomen', qPelvWant, qAbd);
    setRel('thorax', qAbd, qThx);
    setRel('neck', qThx, qNeck);

    const curBT = anglesOf(rot(p['thigh' + backSide]));
    const curBS = anglesOf(rot(p['shin' + backSide]));
    if (!state.released) {
      const sT = clamp(curBT.lat, -.75, .75);
      const sS = clamp(curBS.lat, -.75, .75);
      state.relT = curBT.pitch;
      state.relS = curBS.pitch;
      state.relLatT = sT / Math.sqrt(Math.max(.2, 1 - sT * sT));
      state.relLatS = sS / Math.sqrt(Math.max(.2, 1 - sS * sS));
    }

    let kLeadT = 1.48, kLeadS = -1.18, kLeadLatT = 0, kLeadLatS = 0;
    let kBackT = .11, kBackS = -2.10, kBackLatT = 0, kBackLatS = 0, kFootP = -2.55;
    for (const leg of ['L', 'R']) {
      const front = leg === lead;
      const oT = off['thigh' + leg], oS = off['shin' + leg];
      if (front) {
        const physT0 = stLeadT.pitch - oT;
        const physS0 = stLeadS.pitch - oS;
        const thighSq = physT0 + (.90 - physT0) * sq;
        const shinSq = physS0 + (-.85 - physS0) * sq;
        const thighAbs = thighSq + (1.48 - thighSq) * drop + oT;
        const shinAbsRaw = shinSq + (-1.18 - shinSq) * drop + oS;
        const shinAbs = Math.max(shinAbsRaw, thighAbs - 3.02);
        const latTrip = stLeadT.lat * .60;
        const latS_Trip = stLeadS.lat * .60;
        const latT = stLeadT.lat * (1 - shift) + ((latCtrl * .25) * (1 - xfer) + (latTrip + latCtrl * .20) * xfer) * shift;
        const latS = stLeadS.lat * (1 - shift) + ((latCtrl * .75) * (1 - xfer) + (latS_Trip + latCtrl * .45) * xfer) * shift;
        kLeadT = thighAbs; kLeadS = shinAbs; kLeadLatT = latT; kLeadLatS = latS;
        const qThigh = limbRot(thighAbs, latT);
        const qShin = limbRot(shinAbs, latS);
        const qFoot = worldRot('foot' + leg, 0, 0);
        const qRefP = rot(p.pelvis).slerp(qPelvWant, xfer);
        const stabFade = state.thighOverhang ? .60 : .75;
        const qStabX = new Q().slerp(qStab, 1 - stabFade * xfer);
        setRel('thigh' + leg, qRefP, qStabX.multiply(qThigh));
        setRel('shin' + leg, qThigh, qShin);
        setRel('foot' + leg, qShin, qFoot);
      } else if (!state.released) {
        // Non-ratcheting symmetric squat + gentle unload before release
        const physT0 = stBackT.pitch - oT;
        const physS0 = stBackS.pitch - oS;
        const thighSq = physT0 + (.90 - physT0) * sq + oT;
        const shinSq = physS0 + (-.85 - physS0) * sq + oS;
        const pushIn = ease(t, .15, .15 + .35);
        const soft = ease(t, .15 + .20, .90);
        const tgtT = thighSq + .03 * soft;
        const tgtS = shinSq - .06 * soft;
        const tgtLatT = stBackT.lat - leadSign * .06 * pushIn * (1 - .5 * soft);
        const tgtLatS = stBackS.lat;
        kBackT = tgtT; kBackS = tgtS; kBackLatT = tgtLatT; kBackLatS = tgtLatS; kFootP = 0;
        const qThigh = limbRot(tgtT, tgtLatT);
        const qShin = limbRot(tgtS, tgtLatS);
        const qFoot = worldRot('foot' + leg, 0, 0);
        setRel('thigh' + leg, qPelvWant, qThigh);
        setRel('shin' + leg, qThigh, qShin);
        setRel('foot' + leg, qShin, qFoot);
      } else {
        const smoothRel = ease(tr, 0, .35);
        const backLat = (state.relLatT ?? 0) * (1 - smoothRel) + (-leadSign * halfSt * .45) * smoothRel;
        const shinLat = (state.relLatS ?? 0) * (1 - smoothRel) + (-leadSign * halfSt * .22) * smoothRel;
        const t0 = state.relT ?? 1.0;
        const s0 = state.relS ?? -.90;
        const bT = (state.thighOverhang ? .36 : .13) * (1 - xfer) + (state.thighOverhang ? .36 : .11) * xfer;
        const wFoot = state.released ? ease(xferT, .05, .65) : 0;
        const bSBase = state.thighOverhang ? -2.02 : -2.10;
        const kneeY = state.kneeTouchY ?? state.kneeRadiusY ?? .05;
        const shinL = Math.max(.25, state.shinLen ?? .40);
        const footD = state.footKneelDepth ?? .06;
        const thighPitchErr = clamp(curBT.pitch - (bT + oT), -.12, .65);
        const bSRest = clamp(-Math.PI * .5 - Math.asin(clamp((footD - kneeY) / shinL, -.25, .40)) + .08 - thighPitchErr, -2.10, -1.40);
        const bS = state.thighOverhang ? (-1.95 * (1 - xfer) + bSBase * xfer) : (-1.95 * (1 - wFoot) + bSRest * wFoot);
        const thighAbs = t0 * (1 - swing) + (bT + oT) * swing;
        const shinTucked = s0 * (1 - tuck) + (-1.88 + 1.0 * oS) * tuck;
        const shinAbsRawB = shinTucked * (1 - drop) + (bS + 1.0 * oS) * drop;
        const shinAbs = Math.max(shinAbsRawB, thighAbs - 2.85);
        // When the shin is carrying weight, lower the toes towards the floor.
        // The UAL foot has about 18 cm of toe leverage. Allow 5 cm for the
        // difference between commanded and loaded ankle height before flexing.
        const toePitch = clamp(-2.70 + (backFoot.y - footD - .05) / .18, -2.70, -2.40);
        const footPitch = (state.thighOverhang ? -2.55 : (-2.55 * (1 - wFoot) + toePitch * wFoot)) * flipFoot;
        kBackT = thighAbs; kBackS = shinAbs; kBackLatT = backLat; kBackLatS = shinLat; kFootP = footPitch;
        const qThigh = limbRot(thighAbs, backLat);
        const qShin = limbRot(shinAbs, shinLat);
        const qFoot = worldRot('foot' + leg, footPitch, 0);
        setRel('thigh' + leg, qPelvWant, qThigh);
        setRel('shin' + leg, qThigh, qShin);
        setRel('foot' + leg, qShin, qFoot);
      }
      const qUA = worldRot('upper_arm' + leg, .20 * sq, 0);
      const qFA = worldRot('forearm' + leg, .50 * sq, 0);
      setRel('upper_arm' + leg, qThx, qUA);
      setRel('forearm' + leg, qUA, qFA);
    }
    state.kneelEnd = {
      lean, wantLat, pelvRoll, xfer, drop,
      leadT: kLeadT, leadS: kLeadS, leadLatT: kLeadLatT, leadLatS: kLeadLatS,
      backT: kBackT, backS: kBackS, backLatT: kBackLatT, backLatS: kBackLatS, footPitch: kFootP,
      stabFade: state.thighOverhang ? .60 : .75,
    };
    state.lastTargets = Object.fromEntries(actor.parts.filter(pt => pt.target).map(pt => [pt.name, pt.target.clone()]));
  } else {
    // Shift to the front foot, bring the rear foot forward, transfer
    // load to both feet, then extend the legs together.
    const kEnd = state.kneelEnd ?? {
      lean: .28, wantLat: -leadSign * .10, pelvRoll: 0, xfer: 1, drop: 1,
      leadT: 1.48 + off['thigh' + lead], leadS: -1.18 + off['shin' + lead], leadLatT: 0, leadLatS: 0,
      backT: .11 + off['thigh' + backSide], backS: -2.10 + off['shin' + backSide], backLatT: 0, backLatS: 0,
      footPitch: -2.55, stabFade: .65,
    };
    const rs = state.rise ?? {};
    const halfSt = state.halfStance ?? .20;

    const uShift1 = ease(t, 0, rs.shiftSeconds);
    const tr2 = rs.shiftedAt != null ? Math.max(0, t - rs.shiftedAt) : 0;
    const uLift1 = rs.shiftedAt != null ? ease(tr2, 0, .75) : 0;
    const uTuck = rs.shiftedAt != null ? ease(tr2, .14, .42) : 0;
    const uFlip = rs.shiftedAt != null ? ease(tr2, .26, .66) : 0;
    const uSwing = rs.shiftedAt != null ? ease(tr2, .16, .64) : 0;
    const uPlace = rs.shiftedAt != null ? ease(tr2, .45, 1.18) : 0;
    const tr3 = rs.transferStart != null ? Math.max(0, t - rs.transferStart) : 0;
    const uXferF = rs.transferStart != null ? ease(tr3, 0, .55) : 0;
    const tr4 = rs.loadedAt != null ? Math.max(0, t - rs.loadedAt) : 0;
    const uExt = rs.loadedAt != null ? ease(tr4, 0, 1.35) : 0;
    const uSettle = rs.loadedAt != null ? ease(tr4, 1.10, 1.50) : 0;

    const finalMidLat = rs.finalMidLat ?? (-leadSign * halfSt);

    // Trunk lean: slightly forward over foot[lead] in R1/R2 (helps unload knee & keep COM forward of heel),
    // gentle squat lean in R3, 0 in R4!
    const lean1 = kEnd.lean * (1 - uShift1) + .34 * uShift1;
    const lean2 = lean1 * (1 - uLift1) + .26 * uLift1;
    const lean3 = lean2 * (1 - uXferF) + .20 * uXferF;
    const lean = lean3 * (1 - uExt);

    // Target lateral COM relative to foot[lead]:
    // R1 drives COM ALL THE WAY over foot[lead] (lat -> 0.005m), R3 moves to midpoint between BOTH feet!
    const wantLat1 = kEnd.wantLat * (1 - uShift1) + (-leadSign * .022) * uShift1;
    const wantLat = wantLat1 * (1 - uXferF) + finalMidLat * uXferF;
    const cpErr = (latErr - wantLat) + .38 * latVel;
    // Active lateral leg pull (strong in R1 to pull off knee, calm in R2/R3/R4!)
    const latLim = .24 * (1 - uLift1) + .14 * uLift1;
    const latCtrl = clamp(.75 * cpErr, -latLim, latLim) * (1 - uSettle);

    // Trunk counter-roll toward foot[lead] ONLY while COM is still on the back-knee side (never overshoots outside lead!)
    const latToBack = latErr * (-leadSign); // >0 when COM is toward back knee
    const trunkShiftRoll = leadSign * clamp((latToBack - .025) * 1.35, 0, .24) * uShift1 * (1 - uLift1);
    const pelvRoll = (kEnd.pelvRoll * (1 - uShift1) + clamp(-.30 * cpErr, -.10, .10) * uShift1) * (1 - uExt);

    const curLeadT = anglesOf(rot(p['thigh' + lead])).pitch;
    const rollW = clamp(Math.cos(curLeadT), .18, 1);
    const pitchW = clamp(.40 + .60 * Math.cos(curLeadT), .40, 1);
    const qPelvWant = worldRot('pelvis', -lean, pelvRoll);
    const qStab = pelvStabilizer(qPelvWant, rollW, 2.8, 3.6, .58, .35, .42, pitchW);
    // Apply lateral counter-lean cleanly on abdomen/thorax to pull upper-body COM over foot[lead] without fighting pelvis!
    const qAbd = worldRot('abdomen', -lean * .64, trunkShiftRoll * .55);
    const qThx = worldRot('thorax', -lean, trunkShiftRoll);
    const qNeck = worldRot('neck', -lean * .58, trunkShiftRoll * .35);
    setRel('abdomen', qPelvWant, qAbd);
    setRel('thorax', qAbd, qThx);
    setRel('neck', qThx, qNeck);

    // Smoothly ramp pelvis stabilizer back ON during R1 (from kneel-hold xfer=1 -> active single-leg balance!)
    const refBlend0 = kEnd.xfer ?? 1;
    const refBlend1 = refBlend0 * (1 - uShift1) + .10 * uShift1;
    const refBlend = refBlend1 * (1 - uXferF) + .85 * uXferF;
    const qRefP = rot(p.pelvis).slerp(qPelvWant, refBlend);
    const stab0 = 1 - (kEnd.stabFade ?? .65) * refBlend0;
    const stab1 = stab0 * (1 - uShift1) + .95 * uShift1;
    const stabScale = stab1 * (1 - .65 * uExt);
    const qStabX = new Q().slerp(qStab, stabScale);

    for (const leg of ['L', 'R']) {
      const front = leg === lead;
      const oT = off['thigh' + leg], oS = off['shin' + leg];
      if (front) {
        // R1: stay at kneel depth (do NOT lift back knee prematurely!) while pulling pelvis laterally over foot[lead]!
        // R2: rise smoothly to mid-squat (0.90/-0.85, exact mirror of V18B kneel!)
        // R3: hold mid-squat while transferring load to BOTH feet!
        // R4: extend smoothly to exact standing (stLeadT/S)!
        const tPre = kEnd.leadT * (1 - uShift1) + Math.min(kEnd.leadT, 1.38 + oT) * uShift1;
        const sPre = kEnd.leadS * (1 - uShift1) + Math.max(kEnd.leadS, -1.16 + oS) * uShift1;
        const tSq = tPre * (1 - uLift1) + (.90 + oT) * uLift1;
        const sSq = sPre * (1 - uLift1) + (-.85 + oS) * uLift1;
        const thighAbs = tSq * (1 - uExt) + stLeadT.pitch * uExt;
        const shinAbs = sSq * (1 - uExt) + stLeadS.pitch * uExt;

        const latT1 = kEnd.leadLatT * (1 - uShift1) + (latCtrl * .35) * uShift1;
        const latS1 = kEnd.leadLatS * (1 - uShift1) + (latCtrl * .85) * uShift1;
        const latT = latT1 * (1 - uXferF) + (stLeadT.lat + latCtrl * .15) * uXferF;
        const latS = latS1 * (1 - uXferF) + (stLeadS.lat + latCtrl * .30) * uXferF;

        const qThigh = limbRot(thighAbs, latT);
        const qShin = limbRot(shinAbs, latS);
        const qFoot = worldRot('foot' + leg, 0, 0);
        setRel('thigh' + leg, qRefP, qStabX.clone().multiply(qThigh));
        setRel('shin' + leg, qThigh, qShin);
        setRel('foot' + leg, qShin, qFoot);
      } else {
        // R1: actively push sideways from the floor-supported knee (abduct thigh slightly toward back side -> pushes pelvis toward foot[lead]!)
        // R2: tuck shin, un-flip foot in mid-air, swing thigh forward, plant FLAT beside foot[lead] in parallel squat (0.90/-0.85)!
        // R3: hold parallel squat & share weight!
        // R4: synchronized extend to standing (stBackT/S)!
        const pushOut = -leadSign * clamp(latToBack * 1.1, 0, .24) * uShift1 * (1 - uSwing);
        const tPre = kEnd.backT * (1 - uShift1) + Math.min(kEnd.backT, .28 + oT) * uShift1;
        const uPreTuck = ease(t, 0, .45);
        const sPre = state.thighOverhang ? kEnd.backS : (kEnd.backS * (1 - uPreTuck) + Math.min(kEnd.backS, -2.10 + oS) * uPreTuck);
        // Moderate clearance and floor-kiss touchdown beside foot[lead] at exact original stance width (2*halfSt):
        // Since pelvis is shifted ~halfSt over foot[lead] during R2, abducting back leg outward by ~halfSt*1.05
        // lands foot[back] right at its original t=0 spot, then fades to 0 as pelvis returns to midline in R3!
        const tSw = tPre * (1 - uSwing) + (.84 + oT) * uSwing;
        const tLand = tSw * (1 - uPlace) + (.86 + oT) * uPlace;
        const tSq = tLand * (1 - uXferF) + (.86 + oT) * uXferF;
        const thighAbs = tSq * (1 - uExt) + stBackT.pitch * uExt;

        const sTk = sPre * (1 - uTuck) + (-1.72 + oS) * uTuck;
        const sLand = sTk * (1 - uPlace) + (-1.18 + oS) * uPlace;
        const sSq = sLand * (1 - uXferF) + (-.97 + oS) * uXferF;
        const shinAbs = sSq * (1 - uExt) + stBackS.pitch * uExt;

        // Tuck the toes clear again before the rear leg swings forward.
        const footPitch = MathUtils.lerp(kEnd.footPitch ?? -2.55, -2.70, ease(t, 0, .42)) * (1 - uFlip);
        const latT1 = kEnd.backLatT + pushOut;
        const widePlace = -leadSign * clamp(halfSt * 1.05, .14, .26) * (1 - uXferF);
        const latT = latT1 * (1 - uSwing) + (stBackT.lat + widePlace) * uSwing;
        // Carry the thigh's lateral push through the shin until swing.
        // Otherwise the loaded shin rolls onto its edge during weight transfer.
        const latS = kEnd.backLatS * (1 - uSwing) + pushOut + (stBackS.lat + widePlace * .65) * uSwing;

        const qThigh = limbRot(thighAbs, latT);
        const qShin = limbRot(shinAbs, latS);
        const qFoot = worldRot('foot' + leg, footPitch, 0);
        setRel('thigh' + leg, qPelvWant, qThigh);
        setRel('shin' + leg, qThigh, qShin);
        setRel('foot' + leg, qShin, qFoot);
      }
      const armFade = 1 - uExt;
      const qUA = worldRot('upper_arm' + leg, .20 * armFade, 0);
      const qFA = worldRot('forearm' + leg, .50 * armFade, 0);
      setRel('upper_arm' + leg, qThx, qUA);
      setRel('forearm' + leg, qUA, qFA);
    }
  }
}

// Give the UAL rear ankle time to unload on either side before swinging.
// The offline planner can still request an explicit transfer duration.
export function descentTiming({spec, locomotion}) {
  const {actor, foot} = locomotion.kneel ?? {};
  const model = spec?.objects?.find(o => o.id === actor)?.actor?.model;
  // With the UAL2 right shin behind, begin flexion sooner to avoid losing
  // the loaded knee before the cue. Keep the opposite transfer unchanged.
  return isFemale(model) && foot === 'L' ? {start:.08, end:1.10} : {start:.16, end:1.15};
}

export function stagedKneel(config, shiftSeconds = 1.05, options = {}) {
  const {start:dropStart, end:dropEnd, releaseBlend = 0} = {...descentTiming(config), ...options};
  const {kneel, rise} = config.locomotion;
  if (!kneel || config.actors.length !== 1 || config.actors[0] !== kneel.actor || config.locomotion.trip || config.locomotion.assist ||
      (rise && (rise.actor !== kneel.actor || rise.at <= kneel.at))) {
    throw Error('Staged kneel requires one actor and an optional later rise');
  }
  const supportHint = new Map();
  let stableSeconds = 0, kneeSeconds = 0, kneeConfirmed = false;
  const ref = Object.create(null), starting = Object.create(null), phase = Object.create(null);
  const kneelState = Object.create(null);
  const help = ({actors,seconds:elapsed,dt,tick}) => {
    // Authored cues use scene seconds. Stored events use the solver's local clock.
    const seconds=elapsed+(config.spec?.body_interaction?.at ?? 0);
    const phases={}, events=[], release={};

    const send = (id,kind,info={}) => events.push({tick,seconds:elapsed,id,kind,...info});
    for(const actor of actors) {
      const id=actor.id;
      ref[id] ??= Object.fromEntries(actor.parts.map(p=>[p.name,p.standing?.w!=null ? new Q().copy(p.standing):rot(p)]));
      const isRise=rise?.actor===id && seconds>=rise.at;
      const down=kneel?.actor===id && seconds>=kneel.at;
      if(!isRise && !down) continue;
      const part=keyed(actor), pelvis=point(part.pelvis);
      const label=isRise?'rise':'kneel';
      if(phase[id]==='recovered' || phase[id]==='failed') { supportHint.delete(id); continue; }
      if (isRise && phase[id] !== 'rise' && !kneeConfirmed) {
        send(id,'kneel_incomplete',{height_m:point(part[kneel.foot==='R'?'shinL':'shinR']).y});
        send(id,'rise_failed');
        phase[id]='failed';
        supportHint.delete(id);
        continue;
      }
      const t=seconds-(isRise ? rise.at : kneel.at);
      if(!starting[id] || phase[id]!==label) {
        // The fall controller still targets the impact posture. Start a rise from
        // the actual resting pose, which can differ after rolling or sliding.
        starting[id]=Object.fromEntries(actor.parts.filter(p=>p.target).map(p=>{
          const parent=typeof p.parent==='string' ? part[p.parent] : p.parent;
          const pose=isRise && actor.fallen && parent
            ? inverse(rot(parent)).multiply(rot(p)) : p.target.clone();
          return [p.name,pose];
        }));
        starting[id].fromKneel=isRise && phase[id]==='kneel';
        phase[id]=label; send(id,label);
      }
      if(!isRise){
        const side=kneel.foot==='R'?'L':'R';
        const loaded=!actor.fallen && kneeLoad(config.world,part['shin'+side],dt)>0;
        kneeSeconds=loaded===kneeConfirmed ? 0 : kneeSeconds+dt;
        if(kneeSeconds+1e-9>=.05){
          kneeSeconds=0;
          kneeConfirmed=loaded;

          send(id,loaded?'kneel_supported':'kneel_lost',{side});
        }
      }
      phases[id]=label;
      const ks = (kneelState[id] ??= { released: false, releasedAt: null, dropStart, dropEnd });
      const lead = kneel?.foot ?? 'L';
      if(kneel && kneel.actor===id) {
        const back = lead === 'R' ? 'L' : 'R';
        if (!isRise) {
          if (ks.halfStance == null) {
            ks.halfStance = Math.abs(point(part.footL).distanceTo(point(part.footR))) * .5;
            ks.standPelvisY = pelvis.y;
            ks.standFootY = Math.min(point(part.footL).y, point(part.footR).y);
            ks.shinLen = point(part.shinL).distanceTo(point(part.footL));
            const fwd0 = new V(0,0,1).applyQuaternion(ref[id].pelvis); fwd0.y=0; fwd0.normalize();
            const com0 = actor.com ? new V(...actor.com) : point(part.pelvis);
            ks.standFwd = com0.clone().sub(point(part['foot'+lead])).dot(fwd0);
            // Measure distal thigh overhang vs anterior shin knee radius directly on colliders
            const pT = part['thigh'+back], pS = part['shin'+back];
            const kInT = point(pS).sub(point(pT)).applyQuaternion(inverse(ref[id]['thigh'+back]));
            const vT = pT.body.collider(0).vertices?.(), vS = pS.body.collider(0).vertices?.();
            let maxThighOver = 0, maxShinK = 0;
            if (vT) for (let i = 0; i < vT.length; i += 3) maxThighOver = Math.max(maxThighOver, vT[i+1] - kInT.y);
            if (vS) for (let i = 0; i < vS.length; i += 3) {
              if (Math.hypot(vS[i], vS[i+1], vS[i+2]) <= .12) maxShinK = Math.max(maxShinK, -vS[i+2]);
            }
            ks.thighOverhang = maxThighOver > maxShinK + .01;
            const side0 = fwd0.clone().cross(up).normalize();
            const qFootKneel = new Q().setFromAxisAngle(side0, -2.70).multiply(ref[id]['foot'+back]);
            const vF = part['foot'+back].body.collider(0).vertices?.();
            let minFootY = 0;
            if (vF) {
              const vt = new V();
              for (let i = 0; i < vF.length; i += 3) {
                vt.set(vF[i], vF[i+1], vF[i+2]).applyQuaternion(qFootKneel);
                if (vt.y < minFootY) minFootY = vt.y;
              }
            }
            ks.footKneelDepth = -minFootY;
            ks.kneeRadiusY = maxShinK;
          }
          const kLoadNow = ks.released ? kneeLoad(config.world, part['shin'+back], dt) : 0;
          const kyNow = point(part['shin'+back]).y;
          if (ks.released && ks.preXferAt == null && (kLoadNow > 0 || (t - (ks.releasedAt ?? 99) > .70 && kyNow < (ks.thighOverhang ? .048 : .056)))) {
            ks.preXferAt = t;
            if (!kLoadNow) send(id,'kneel_preload');
          }
          if (ks.released && ks.kneeTouchAt == null && kLoadNow > 0) {
            ks.kneeTouchAt = t;
            const trNow = Math.max(0, t - (ks.releasedAt ?? 99));
            ks.dropAtTouch = ease(trNow, dropStart, dropEnd);
            ks.kneeTouchY = kyNow;
          }
        }
        if (!isRise && !ks.released) {
          const forward = new V(0,0,1).applyQuaternion(ref[id].pelvis); forward.y=0; forward.normalize();
          const sideVec = forward.clone().cross(up).normalize();
          const com = actor.com ? new V(...actor.com) : point(part.pelvis);
          const lat = Math.abs(com.clone().sub(point(part['foot'+lead])).dot(sideVec));
          const latVelAbs = actor.velocity ? Math.abs(new V(...actor.velocity).dot(sideVec)) : 0;
          const halfSt = ks.halfStance;
          if (t >= 1.45 || (t >= .75 && lat < Math.max(.055, halfSt * .355) && latVelAbs < .18)) {
            if (t >= 1.45) send(id,'kneel_release_timeout');
            ks.released = true;
            ks.releasedAt = t;
          }
        }
        if (isRise || ks.released) release[id] = [back];
        if (!isRise) {
          const sgnK = lead === 'L' ? 1 : -1;
          const halfSt = ks.halfStance ?? .20;
          const sq = ease(t, 0, .70);
          const sh = ease(t, .15, .90);
          const trK = Math.max(0, t - (ks.releasedAt ?? 99));
          const drRaw = ks.released ? ease(trK, dropStart, dropEnd) : 0;
          const xferT = (ks.kneeTouchAt ?? ks.preXferAt) != null ? Math.max(0, t - (ks.kneeTouchAt ?? ks.preXferAt) - .02) : Math.max(0, trK - dropEnd);
          const xfer = ks.released ? ease(xferT, 0, .45) : 0;
          const drK = ks.dropAtTouch != null ? Math.min(1, ks.dropAtTouch) : drRaw;
          const dStand = Math.max(0, (ks.standFwd ?? .056) - .058);
          const fwdHoldV = -.16 - .55 * dStand;
          const fwdH = -.07 + (-.14 + .07) * sq + (fwdHoldV - (-.14)) * xfer;
          const latOverLead = ks.released ? .050 * drK : 0;
          const latTripH = ks.thighOverhang ? Math.min(halfSt * .60, .125) : halfSt * .60;
          const latTarget = latOverLead * (1 - xfer) + latTripH * xfer;
          ks.kneelHint = { fwd: fwdH, lat: sgnK * latTarget };
          supportHint.set(id, { lead, weight: .5 + .50 * sh, ...ks.kneelHint });
        } else {
          const sgn = lead === 'L' ? 1 : -1;
          const halfSt = ks.halfStance ?? .20;
          const rs = (ks.rise ??= {
            shiftSeconds,
            shiftedAt: null, transferStart: null, bothLoadedTime: 0, loadedAt: null,
            finalMidLat: sgn * halfSt,
          });
          const forward = new V(0,0,1).applyQuaternion(ref[id].pelvis); forward.y=0; forward.normalize();
          const sideVec = forward.clone().cross(up).normalize();
          const pLead = point(part['foot'+lead]), pBack = point(part['foot'+back]);
          const com = actor.com ? new V(...actor.com) : point(part.pelvis);
          const comVel = actor.velocity ? new V(...actor.velocity) : new V();
          const latToBack = com.clone().sub(pLead).dot(sideVec) * sgn;
          const latVel = comVel.dot(sideVec);
          const clampLat = (v) => sgn > 0 ? clamp(v, halfSt * .55, halfSt * 1.25) : clamp(v, -halfSt * 1.25, -halfSt * .55);

          // Stage R1 -> R2: wait until COM has genuinely shifted over foot[lead] (latToBack < 0.055m)!
          if (rs.shiftedAt == null && ((t >= .55 && latToBack < .055 && Math.abs(latVel) < .20) || t >= 1.50)) {
            if (t >= 1.50) send(id,'rise_shift_timeout');
            rs.shiftedAt = t;
          }
          // Stage R2 -> R3: back foot swung forward & set down flat beside foot[lead]
          const tr2 = rs.shiftedAt != null ? Math.max(0, t - rs.shiftedAt) : 0;

          if (rs.shiftedAt != null && rs.transferStart == null &&
              ((tr2 >= .95 && actor.support[back]) || tr2 >= 1.28)) {
            send(id,'rise_transfer',{loaded:actor.support[back]});
            rs.transferStart = t;
            const rawMid = pBack.clone().sub(pLead).dot(sideVec) * .5;
            rs.finalMidLat = clampLat(rawMid);
          }
          // Stage R3 -> R4: confirm real TWO-FOOT LOAD TRANSFER in parallel squat BEFORE extension!
          const tr3 = rs.transferStart != null ? Math.max(0, t - rs.transferStart) : 0;
          if (rs.transferStart != null && rs.loadedAt == null) {
            const rawMid = pBack.clone().sub(pLead).dot(sideVec) * .5;
            const aM = 1 - Math.exp(-dt / .04);
            rs.finalMidLat = rs.finalMidLat * (1 - aM) + clampLat(rawMid) * aM;
            const bothLoaded = !!(actor.support.L && actor.support.R);
            rs.bothLoadedTime = (tr3 >= .32 && bothLoaded) ? rs.bothLoadedTime + dt : 0;
            if ((tr3 >= .50 && rs.bothLoadedTime >= .15 && Math.abs(latVel) < .18)) {
              send(id,'rise_extension',{both_seconds:rs.bothLoadedTime});
              rs.loadedAt = t;
            }
          }
          const tr4 = rs.loadedAt != null ? Math.max(0, t - rs.loadedAt) : 0;
          if (rs.loadedAt != null) {
            const rawMid = pBack.clone().sub(pLead).dot(sideVec) * .5;
            const aM = 1 - Math.exp(-dt / .05);
            rs.finalMidLat = rs.finalMidLat * (1 - aM) + clampLat(rawMid) * aM;
          }

          const kHint = ks.kneelHint ?? { fwd: -.16, lat: sgn * halfSt * .60 };
          const uShift1 = ease(t, 0, rs.shiftSeconds);
          const uXferF = rs.transferStart != null ? ease(tr3, 0, .55) : 0;
          const uExt = rs.loadedAt != null ? ease(tr4, 0, 1.35) : 0;

          const fwdStand = -clamp(2 * (ks.standFwd ?? .056), .07, .16);
          const fwdPre = kHint.fwd * (1 - uShift1) + Math.min(kHint.fwd, -.16) * uShift1;
          const fwdSq = fwdPre * (1 - uXferF) + (fwdStand - .03) * uXferF;
          const fwdH = fwdSq * (1 - uExt) + fwdStand * uExt;

          const latOver = kHint.lat * (1 - uShift1) + (sgn * .022) * uShift1;
          const latH = latOver * (1 - uXferF) + rs.finalMidLat * uXferF;
          supportHint.set(id, {
            lead,
            weight: 1,
            fwd: fwdH,
            lat: latH,
            riseDynFlat: rs.shiftedAt != null,
            riseExt: uExt,
          });
        }
      }
      posture(actor,ref[id],t,isRise,starting[id],lead,ks);

      // Blend local joint targets from the measured pose at release.
      // Preserve the twist that pitch and lateral angles cannot represent.
      if (!isRise && ks.released && t-ks.releasedAt < releaseBlend) {
        const back = lead === 'L' ? 'R' : 'L';
        const u = ease(t-ks.releasedAt, 0, releaseBlend);
        ks.releasePose ??= {};
        for (const segment of ['thigh','shin','foot']) {
          const bone = part[segment+back];
          ks.releasePose[segment] ??= inverse(rot(part[bone.parent])).multiply(rot(bone));
          bone.target.slerp(ks.releasePose[segment], 1-u);
        }
      }
      if (isRise) {
        const extended = ks.rise?.loadedAt != null && t - ks.rise.loadedAt >= 1.35;
        const lv = part.pelvis.body.linvel();
        // The UAL pelvis has a forward pitch even in the standing pose.
        const upP = up.clone().applyQuaternion(rot(part.pelvis).multiply(inverse(ref[id].pelvis)));
        const standing = extended && !actor.fallen &&
          pelvis.y > Math.max(.78, .86 * ks.standPelvisY) && point(part.head).y > 1.4 &&
          actor.support.L && actor.support.R && upP.y > Math.cos(.22) &&
          Math.abs(lv.y) < .18 && Math.hypot(lv.x, lv.z) < .20;
        stableSeconds = standing ? stableSeconds + dt : 0;
        const recovered = stableSeconds >= .25;
        if (recovered || t >= 5.4) {
          phase[id]=recovered?'recovered':'failed';
          send(id,recovered?'rise_complete':'rise_failed');
          supportHint.delete(id);
          delete phases[id];
        }
      }
    }
    const ankleBalance = phase[kneel.actor] === 'recovered' ? kneel.actor : null;
    return {phases,events,release,ankleBalance};
  };
  return {help, supportTorque: (actor,bearing,normal,side) =>
    ankleTorque(actor,bearing,normal,side,supportHint.get(actor.id))};
}
