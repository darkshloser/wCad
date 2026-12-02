// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
//
// Proprietary and confidential. Unauthorized copying, use, modification or distribution
// is prohibited. See the LICENSE file at the root of this repository.

//! EXPERIMENT (2026-11-30): prepares one cell of the editable copy in the browser's cell worker.
//!
//! Input: a cell in the element wire format WCE1 (packages/store-contract/src/wireFormat.ts).
//! Output: the same data as flat arrays ("WCP1", read by apps/web/src/data/cellPrep/format.ts)
//! plus, per object, the coordinates to draw — arcs tessellated for the current zoom (the rule of
//! packages/geo-core/src/arc/tessellate.ts) and circles as rings when WebGL draws them (the rule
//! of OpenLayers' fromCircle and apps/web/src/map/hitTest.ts circleSegments). Texts and block
//! references are left to JavaScript. apps/web/src/data/cellPrep/prepareJs.ts writes the same
//! bytes in JavaScript; the worker compares the two on its first cell.
//!
//! Plain C ABI, no dependencies: cp_alloc / cp_free for the input, cp_prepare, then
//! cp_out_ptr / cp_out_len to read the result and cp_out_free to release it.

use std::cell::RefCell;
use std::f64::consts::{FRAC_PI_2, PI, TAU};

thread_local! {
    static OUT: RefCell<Vec<u8>> = RefCell::new(Vec::new());
}

const KIND_POINT: u8 = 1;
const KIND_LINE: u8 = 2;
const KIND_POLYLINE: u8 = 3;
const KIND_POLYGON: u8 = 4;
const KIND_ARC: u8 = 5;
const KIND_CIRCLE: u8 = 6;

const PARAM_KEYS: usize = 13; // cx cy r startAngle endAngle ccw rx ry rotation height widthFactor halign valign
const CUSTOM_KEY: u8 = 255;
const MAX_SEGMENTS: f64 = 4096.0;

/// Error codes in the output header (0 = ok).
const ERR_MAGIC: u32 = 1;
const ERR_TRUNCATED: u32 = 2;
const ERR_PARAM_KEY: u32 = 3;
const ERR_TRAILING: u32 = 4;

#[no_mangle]
pub extern "C" fn cp_alloc(len: usize) -> *mut u8 {
    let mut v: Vec<u8> = Vec::with_capacity(len.max(1));
    let p = v.as_mut_ptr();
    std::mem::forget(v);
    p
}

/// # Safety
/// `ptr` and `len` must come from one `cp_alloc` call.
#[no_mangle]
pub unsafe extern "C" fn cp_free(ptr: *mut u8, len: usize) {
    drop(Vec::from_raw_parts(ptr, 0, len.max(1)));
}

/// Prepares `len` bytes at `ptr`; returns the length of the output (read with cp_out_ptr).
///
/// # Safety
/// `ptr` must point to `len` readable bytes.
#[no_mangle]
pub unsafe extern "C" fn cp_prepare(ptr: *const u8, len: usize, tolerance: f64, rings: u32) -> u32 {
    let input = std::slice::from_raw_parts(ptr, len);
    let out = match prepare(input, tolerance, rings != 0) {
        Ok(v) => v,
        Err(code) => error_output(code),
    };
    OUT.with(|o| {
        let n = out.len() as u32;
        *o.borrow_mut() = out;
        n
    })
}

#[no_mangle]
pub extern "C" fn cp_out_ptr() -> *const u8 {
    OUT.with(|o| o.borrow().as_ptr())
}

#[no_mangle]
pub extern "C" fn cp_out_len() -> u32 {
    OUT.with(|o| o.borrow().len() as u32)
}

#[no_mangle]
pub extern "C" fn cp_out_free() {
    OUT.with(|o| *o.borrow_mut() = Vec::new());
}

// ------------------------------------------------------------------------------------ reading

struct Reader<'a> {
    b: &'a [u8],
    o: usize,
}

impl<'a> Reader<'a> {
    fn need(&self, n: usize) -> Result<(), u32> {
        if self.o + n > self.b.len() {
            Err(ERR_TRUNCATED)
        } else {
            Ok(())
        }
    }
    fn u8(&mut self) -> Result<u8, u32> {
        self.need(1)?;
        let v = self.b[self.o];
        self.o += 1;
        Ok(v)
    }
    fn u16(&mut self) -> Result<u16, u32> {
        self.need(2)?;
        let v = u16::from_le_bytes([self.b[self.o], self.b[self.o + 1]]);
        self.o += 2;
        Ok(v)
    }
    fn u32(&mut self) -> Result<u32, u32> {
        self.need(4)?;
        let mut a = [0u8; 4];
        a.copy_from_slice(&self.b[self.o..self.o + 4]);
        self.o += 4;
        Ok(u32::from_le_bytes(a))
    }
    fn f64(&mut self) -> Result<f64, u32> {
        self.need(8)?;
        let mut a = [0u8; 8];
        a.copy_from_slice(&self.b[self.o..self.o + 8]);
        self.o += 8;
        Ok(f64::from_le_bytes(a))
    }
    /// A string: its byte offset and length in the input (decoded in JavaScript).
    fn str(&mut self) -> Result<(u32, u32), u32> {
        let len = self.u16()? as usize;
        self.need(len)?;
        let at = self.o as u32;
        self.o += len;
        Ok((at, len as u32))
    }
}

// ------------------------------------------------------------------------------------ writing

#[derive(Default)]
struct Columns {
    kinds: Vec<u8>,
    flags: Vec<u8>,
    versions: Vec<u32>,
    bbox: Vec<f64>,
    exact_start: Vec<u32>,
    exact: Vec<f64>,
    disp_start: Vec<u32>,
    disp: Vec<f64>,
    param_start: Vec<u32>,
    param_key: Vec<u8>,
    param_val: Vec<f64>,
    str_refs: Vec<u32>,
    text_refs: Vec<u32>,
    block_refs: Vec<u32>,
    transforms: Vec<f64>,
    custom_refs: Vec<u32>,
}

fn put_u32(out: &mut Vec<u8>, v: u32) {
    out.extend_from_slice(&v.to_le_bytes());
}

fn section_u8(out: &mut Vec<u8>, v: &[u8]) {
    put_u32(out, v.len() as u32);
    out.extend_from_slice(v);
}

fn section_u32(out: &mut Vec<u8>, v: &[u32]) {
    put_u32(out, (v.len() * 4) as u32);
    for x in v {
        out.extend_from_slice(&x.to_le_bytes());
    }
}

fn section_f64(out: &mut Vec<u8>, v: &[f64]) {
    put_u32(out, (v.len() * 8) as u32);
    for x in v {
        out.extend_from_slice(&x.to_le_bytes());
    }
}

fn error_output(code: u32) -> Vec<u8> {
    let mut out = Vec::with_capacity(24);
    out.extend_from_slice(b"WCP1");
    put_u32(&mut out, code);
    for _ in 0..4 {
        put_u32(&mut out, 0);
    }
    out
}

// ------------------------------------------------------------------------------------ geometry

fn sweep_angle(start: f64, end: f64, ccw: bool) -> f64 {
    let raw = end - start;
    let mut d = raw % TAU;
    if ccw {
        if d <= 0.0 {
            d += TAU;
        }
    } else if d >= 0.0 {
        d -= TAU;
    }
    d
}

/// geo-core segmentCount: chords needed to keep the sagitta within `tolerance`.
fn segment_count(radius: f64, sweep: f64, tolerance: f64) -> usize {
    let s = sweep.abs();
    if tolerance >= radius {
        return (s / FRAC_PI_2).ceil().max(1.0) as usize;
    }
    let max_step = 2.0 * (1.0 - tolerance / radius).acos();
    (s / max_step).ceil().max(1.0).min(MAX_SEGMENTS) as usize
}

/// geo-core tessellate: first and last points from the exact start and end angles. False when the
/// arc is not valid (the caller then draws the stored points).
fn tessellate_arc(disp: &mut Vec<f64>, cx: f64, cy: f64, r: f64, start: f64, end: f64, ccw: bool, tolerance: f64) -> bool {
    if !(r.is_finite() && r > 0.0 && start.is_finite() && end.is_finite() && cx.is_finite() && cy.is_finite()) || !(tolerance > 0.0) {
        return false;
    }
    let sweep = sweep_angle(start, end, ccw);
    let n = segment_count(r, sweep, tolerance);
    disp.push(cx + r * start.cos());
    disp.push(cy + r * start.sin());
    for i in 1..n {
        let a = start + (sweep * i as f64) / n as f64;
        disp.push(cx + r * a.cos());
        disp.push(cy + r * a.sin());
    }
    disp.push(cx + r * end.cos());
    disp.push(cy + r * end.sin());
    true
}

/// hitTest.ts circleSegments.
fn circle_segments(r: f64, tolerance: f64) -> usize {
    if !(r > 0.0) || !(tolerance > 0.0) || tolerance >= r {
        return 16;
    }
    let n = (PI / (1.0 - tolerance / r).acos()).ceil();
    n.max(16.0).min(720.0) as usize
}

/// OpenLayers fromCircle(circle, sides, 0): sides + 1 points, the last repeating the first.
fn circle_ring(disp: &mut Vec<f64>, cx: f64, cy: f64, r: f64, tolerance: f64) {
    let sides = circle_segments(r, tolerance);
    for i in 0..=sides {
        let a = ((i % sides) as f64 * 2.0 * PI) / sides as f64;
        disp.push(cx + r * a.cos());
        disp.push(cy + r * a.sin());
    }
}

// ------------------------------------------------------------------------------------ prepare

fn prepare(b: &[u8], tolerance: f64, rings: bool) -> Result<Vec<u8>, u32> {
    let mut rd = Reader { b, o: 0 };
    rd.need(9)?;
    if &b[0..4] != b"WCE1" {
        return Err(ERR_MAGIC);
    }
    rd.o = 4;
    let truncated = (rd.u8()? & 1) as u32;
    let count = rd.u32()? as usize;
    let (crs_off, crs_len) = rd.str()?;

    let mut c = Columns::default();
    c.kinds.reserve(count);
    c.flags.reserve(count);
    c.versions.reserve(count);
    c.bbox.reserve(count * 4);
    c.str_refs.reserve(count * 4);
    c.exact_start.push(0);
    c.disp_start.push(0);
    c.param_start.push(0);

    let mut params = [f64::NAN; PARAM_KEYS];
    let mut xy: Vec<f64> = Vec::new();

    for n in 0..count {
        let (id_off, id_len) = rd.str()?;
        let (layer_off, layer_len) = rd.str()?;
        let kind = rd.u8()?;
        let flags = rd.u8()?;
        let version = rd.u32()?;
        c.kinds.push(kind);
        c.flags.push(flags);
        c.versions.push(version);
        c.str_refs.extend_from_slice(&[id_off, id_len, layer_off, layer_len]);
        for _ in 0..4 {
            let v = rd.f64()?;
            c.bbox.push(v);
        }
        let n_coords = rd.u32()? as usize;
        let dim = if flags & 1 != 0 { 3 } else { 2 };
        rd.need(n_coords * dim * 8)?;
        xy.clear();
        for _ in 0..n_coords {
            let x = rd.f64()?;
            let y = rd.f64()?;
            c.exact.push(x);
            c.exact.push(y);
            if dim == 3 {
                let z = rd.f64()?;
                c.exact.push(z);
            }
            xy.push(x);
            xy.push(y);
        }
        c.exact_start.push(c.exact.len() as u32);

        for p in params.iter_mut() {
            *p = f64::NAN;
        }
        let mut has_params = false;
        if flags & 2 != 0 {
            let np = rd.u8()?;
            for _ in 0..np {
                let key = rd.u8()?;
                if key == CUSTOM_KEY {
                    let (off, len) = rd.str()?;
                    c.custom_refs.extend_from_slice(&[off, len]);
                } else if (key as usize) >= PARAM_KEYS {
                    return Err(ERR_PARAM_KEY);
                }
                let v = rd.f64()?;
                c.param_key.push(key);
                c.param_val.push(v);
                if (key as usize) < PARAM_KEYS {
                    params[key as usize] = v;
                    has_params = true;
                }
            }
        }
        c.param_start.push(c.param_key.len() as u32);
        if flags & 4 != 0 {
            let (off, len) = rd.str()?;
            c.text_refs.extend_from_slice(&[n as u32, off, len]);
        }
        if flags & 8 != 0 {
            let (off, len) = rd.str()?;
            c.block_refs.extend_from_slice(&[n as u32, off, len]);
            for _ in 0..6 {
                let v = rd.f64()?;
                c.transforms.push(v);
            }
        }

        // What to draw (apps/web/src/map/engine/features.ts toFeature).
        match kind {
            KIND_ARC if has_params && !params[0].is_nan() && !params[2].is_nan() && !params[3].is_nan() && !params[4].is_nan() => {
                let ok = tessellate_arc(&mut c.disp, params[0], params[1], params[2], params[3], params[4], params[5] == 1.0, tolerance);
                if !ok {
                    c.disp.extend_from_slice(&xy);
                }
            }
            KIND_CIRCLE if has_params && !params[0].is_nan() && !params[2].is_nan() => {
                if rings {
                    circle_ring(&mut c.disp, params[0], params[1], params[2], tolerance);
                }
            }
            KIND_POINT => {
                if xy.len() >= 2 {
                    c.disp.extend_from_slice(&xy[0..2]);
                }
            }
            KIND_LINE | KIND_POLYLINE | KIND_POLYGON | KIND_ARC | KIND_CIRCLE => c.disp.extend_from_slice(&xy),
            _ => {} // texts and block references: JavaScript
        }
        c.disp_start.push(c.disp.len() as u32);
    }
    if rd.o != b.len() {
        return Err(ERR_TRAILING);
    }

    let mut out = Vec::with_capacity(64 + c.exact.len() * 8 + c.disp.len() * 8 + count * 64);
    out.extend_from_slice(b"WCP1");
    put_u32(&mut out, 0);
    put_u32(&mut out, count as u32);
    put_u32(&mut out, truncated);
    put_u32(&mut out, crs_off);
    put_u32(&mut out, crs_len);
    section_u8(&mut out, &c.kinds);
    section_u8(&mut out, &c.flags);
    section_u32(&mut out, &c.versions);
    section_f64(&mut out, &c.bbox);
    section_u32(&mut out, &c.exact_start);
    section_f64(&mut out, &c.exact);
    section_u32(&mut out, &c.disp_start);
    section_f64(&mut out, &c.disp);
    section_u32(&mut out, &c.param_start);
    section_u8(&mut out, &c.param_key);
    section_f64(&mut out, &c.param_val);
    section_u32(&mut out, &c.str_refs);
    section_u32(&mut out, &c.text_refs);
    section_u32(&mut out, &c.block_refs);
    section_f64(&mut out, &c.transforms);
    section_u32(&mut out, &c.custom_refs);
    Ok(out)
}
