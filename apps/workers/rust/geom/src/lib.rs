// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
//
// Proprietary and confidential. Unauthorized copying, use, modification or distribution
// is prohibited. See the LICENSE file at the root of this repository.

//! The import geometry helpers in Rust, as the Python extension module `wcad_geom`.
//!
//! Each function mirrors a Python function in apps/workers/wcad_workers expression by expression
//! and must give the same result bit for bit (guardrail G2; the simplify parity rule in
//! simplify.py):
//!
//! - `geometry_row`   = importer.to_wkb + importer.lod_geometries for one row
//! - `simplify`       = simplify.simplify (Douglas-Peucker)
//! - `bounds`         = importer.bounds
//! - `tessellate_arc` = entities/geometry.tessellate_arc (without the radius check, done in Python)
//!
//! sin, cos and acos come from the platform's C library, the same one Python's `math` uses;
//! hypot is CPython's own algorithm (`py_hypot`).
//! wcad_workers/native.py compares this module with the Python code before using it, and uses the
//! Python code when they disagree. Change both or neither.

use pyo3::exceptions::{PyOverflowError, PyValueError};
use pyo3::prelude::*;
use pyo3::types::{PyBytes, PyList, PyTuple};
use std::f64::consts::PI;

type Coord = (f64, f64);

/// LOD tolerances, as LOD_TOLERANCES in simplify.py.
const LOD_TOLERANCES: [f64; 3] = [1.0, 10.0, 100.0];

// ------------------------------------------------------------------------------------ input

fn read_xy(item: &Bound<'_, PyAny>) -> PyResult<Coord> {
    if let Ok(t) = item.downcast::<PyTuple>() {
        if t.len() == 2 {
            return Ok((t.get_item(0)?.extract()?, t.get_item(1)?.extract()?));
        }
    }
    // As Python's `for x, y in coords`: exactly two values.
    let values: Vec<f64> = item.extract()?;
    if values.len() != 2 {
        return Err(PyValueError::new_err(format!("expected 2 values to unpack, got {}", values.len())));
    }
    Ok((values[0], values[1]))
}

fn read_coords(obj: &Bound<'_, PyAny>) -> PyResult<Vec<Coord>> {
    if let Ok(list) = obj.downcast::<PyList>() {
        let mut out = Vec::with_capacity(list.len());
        for item in list.iter() {
            out.push(read_xy(&item)?);
        }
        return Ok(out);
    }
    let mut out = Vec::new();
    for item in obj.iter()? {
        out.push(read_xy(&item?)?);
    }
    Ok(out)
}

// ------------------------------------------------------------------------------------ WKB

fn put_u32(out: &mut Vec<u8>, v: u32) {
    out.extend_from_slice(&v.to_le_bytes());
}

fn put_xy(out: &mut Vec<u8>, c: Coord) {
    out.extend_from_slice(&c.0.to_le_bytes());
    out.extend_from_slice(&c.1.to_le_bytes());
}

fn wkb_point(c: Coord, srid: u32) -> Vec<u8> {
    let mut out = Vec::with_capacity(25);
    out.push(1);
    put_u32(&mut out, 0x2000_0001);
    put_u32(&mut out, srid);
    put_xy(&mut out, c);
    out
}

fn wkb_linestring(coords: &[Coord], srid: u32) -> Vec<u8> {
    let mut out = Vec::with_capacity(13 + 16 * coords.len());
    out.push(1);
    put_u32(&mut out, 0x2000_0002);
    put_u32(&mut out, srid);
    put_u32(&mut out, coords.len() as u32);
    for c in coords {
        put_xy(&mut out, *c);
    }
    out
}

fn wkb_polygon(coords: &[Coord], srid: u32) -> Vec<u8> {
    let first = coords[0];
    let last = coords[coords.len() - 1];
    // `ring[0] != ring[-1]` on tuples: element-wise ==, so -0.0 equals 0.0 and NaN never matches.
    let close = !(first.0 == last.0 && first.1 == last.1);
    let n = coords.len() + usize::from(close);
    let mut out = Vec::with_capacity(17 + 16 * n);
    out.push(1);
    put_u32(&mut out, 0x2000_0003);
    put_u32(&mut out, srid);
    put_u32(&mut out, 1);
    put_u32(&mut out, n as u32);
    for c in coords {
        put_xy(&mut out, *c);
    }
    if close {
        put_xy(&mut out, first);
    }
    out
}

/// Whether `coords` holds at least `k` distinct positions (importer.distinct_vertices >= k).
/// Positions compare as Python tuples in a set: -0.0 equals 0.0; a NaN equals nothing.
fn distinct_at_least(coords: &[Coord], k: usize) -> bool {
    let mut seen: Vec<Coord> = Vec::with_capacity(k);
    for c in coords {
        if !seen.iter().any(|s| s.0 == c.0 && s.1 == c.1) {
            seen.push(*c);
            if seen.len() >= k {
                return true;
            }
        }
    }
    seen.len() >= k
}

fn is_point_kind(kind: &str) -> bool {
    kind == "point" || kind == "text" || kind == "insert"
}

/// importer.to_wkb; Err for no coordinates (Python raises ValueError).
fn to_wkb(kind: &str, coords: &[Coord], srid: u32) -> Result<Vec<u8>, &'static str> {
    if coords.is_empty() {
        return Err("cannot encode geometry with no coordinates");
    }
    if is_point_kind(kind) || coords.len() == 1 {
        return Ok(wkb_point(coords[0], srid));
    }
    if !distinct_at_least(coords, 2) {
        return Ok(wkb_point(coords[0], srid));
    }
    if kind == "polygon" {
        return Ok(wkb_polygon(coords, srid));
    }
    Ok(wkb_linestring(coords, srid))
}

/// MIN_VERTICES in importer.py; the default is 2.
fn min_vertices(kind: &str) -> usize {
    match kind {
        "polygon" => 4,
        _ => 2,
    }
}

// ------------------------------------------------------------------------------------ hypot

/// Python's math.hypot(x, y) (CPython 3.12 `vector_norm`), which is not the C library's hypot:
/// it scales by a power of two, sums the squares in extended precision and applies one
/// correction step, so it is correctly rounded in nearly all cases. Mirrored step by step.
fn py_hypot(x: f64, y: f64) -> f64 {
    let v = [x.abs(), y.abs()];
    let found_nan = v[0].is_nan() || v[1].is_nan();
    let mut max = 0.0_f64;
    for &a in &v {
        if a > max {
            max = a;
        }
    }
    vector_norm(v, max, found_nan)
}

/// (hi, lo) with hi + lo == x * y exactly.
fn dl_mul(x: f64, y: f64) -> (f64, f64) {
    let z = x * y;
    (z, x.mul_add(y, -z))
}

/// (hi, lo) with hi + lo == a + b exactly, for |a| >= |b|.
fn dl_fast_sum(a: f64, b: f64) -> (f64, f64) {
    let hi = a + b;
    (hi, (a - hi) + b)
}

/// frexp's exponent: x == m * 2^e with 0.5 <= m < 1, for finite x > 0.
fn frexp_exp(x: f64) -> i32 {
    let bits = x.to_bits();
    let e = ((bits >> 52) & 0x7ff) as i32;
    if e == 0 {
        // Subnormal: normalise first.
        return frexp_exp(x * f64::from_bits(((54 + 1023) as u64) << 52)) - 54;
    }
    e - 1022
}

/// 2^k exactly, for -1074 <= k <= 1023.
fn pow2(k: i32) -> f64 {
    if k >= -1022 {
        f64::from_bits(((k + 1023) as u64) << 52)
    } else {
        f64::from_bits(1u64 << (k + 1074))
    }
}

fn vector_norm(mut vec: [f64; 2], max: f64, found_nan: bool) -> f64 {
    if max.is_infinite() {
        return max;
    }
    if found_nan {
        return f64::NAN;
    }
    if max == 0.0 {
        return max;
    }
    let max_e = frexp_exp(max);
    if max_e < -1023 {
        for x in vec.iter_mut() {
            *x /= f64::MIN_POSITIVE;
        }
        return f64::MIN_POSITIVE * vector_norm(vec, max / f64::MIN_POSITIVE, found_nan);
    }
    let scale = pow2(-max_e);
    let mut csum = 1.0_f64;
    let mut frac1 = 0.0_f64;
    let mut frac2 = 0.0_f64;
    for &v in &vec {
        let x = v * scale;
        let pr = dl_mul(x, x);
        let sm = dl_fast_sum(csum, pr.0);
        csum = sm.0;
        frac1 += pr.1;
        frac2 += sm.1;
    }
    let mut h = (csum - 1.0 + (frac1 + frac2)).sqrt();
    let pr = dl_mul(-h, h);
    let sm = dl_fast_sum(csum, pr.0);
    csum = sm.0;
    frac1 += pr.1;
    frac2 += sm.1;
    let x = csum - 1.0 + (frac1 + frac2);
    h += x / (2.0 * h);
    h / scale
}

// ------------------------------------------------------------------------------------ simplify

/// simplify.perpendicular_distance, same operation order.
fn perpendicular_distance(p: Coord, a: Coord, b: Coord) -> f64 {
    let dx = b.0 - a.0;
    let dy = b.1 - a.1;
    let len2 = dx * dx + dy * dy;
    if len2 == 0.0 {
        return py_hypot(p.0 - a.0, p.1 - a.1);
    }
    (dy * p.0 - dx * p.1 + b.0 * a.1 - b.1 * a.0).abs() / len2.sqrt()
}

/// simplify.simplify: iterative Douglas-Peucker, same push order.
fn simplify_points(points: &[Coord], tolerance: f64) -> Vec<Coord> {
    if !(tolerance > 0.0) || points.len() <= 2 {
        return points.to_vec();
    }
    let n = points.len();
    let mut keep = vec![false; n];
    keep[0] = true;
    keep[n - 1] = true;
    let mut stack: Vec<(usize, usize)> = vec![(0, n - 1)];
    while let Some((first, last)) = stack.pop() {
        if last <= first + 1 {
            continue;
        }
        let mut max_dist = -1.0_f64;
        let mut index: Option<usize> = None;
        let a = points[first];
        let b = points[last];
        for (i, p) in points.iter().enumerate().take(last).skip(first + 1) {
            let d = perpendicular_distance(*p, a, b);
            if d > max_dist {
                max_dist = d;
                index = Some(i);
            }
        }
        if let Some(i) = index {
            if max_dist > tolerance && i > first {
                keep[i] = true;
                stack.push((first, i));
                stack.push((i, last));
            }
        }
    }
    points.iter().zip(keep).filter(|(_, k)| *k).map(|(p, _)| *p).collect()
}

// ------------------------------------------------------------------------------------ arcs

/// Python's max(a, b) and min(a, b) for floats: the first argument unless the second compares
/// greater (smaller), so a NaN second argument is never chosen.
fn py_max(a: f64, b: f64) -> f64 {
    if b > a {
        b
    } else {
        a
    }
}

fn py_min(a: f64, b: f64) -> f64 {
    if b < a {
        b
    } else {
        a
    }
}

/// math.ceil(x) as Python raises it for NaN and infinities.
fn py_ceil(x: f64) -> PyResult<f64> {
    if x.is_nan() {
        return Err(PyValueError::new_err("cannot convert float NaN to integer"));
    }
    if x.is_infinite() {
        return Err(PyOverflowError::new_err("cannot convert float infinity to integer"));
    }
    Ok(x.ceil())
}

fn tessellate(cx: f64, cy: f64, radius: f64, start: f64, end: f64, tolerance: f64, max_segments: usize) -> PyResult<Vec<Coord>> {
    let mut sweep = end - start;
    while sweep <= 0.0 {
        sweep += 2.0 * PI;
    }
    let segments: f64 = if tolerance <= 0.0 || tolerance >= radius {
        8.0
    } else {
        let max_step = 2.0 * py_max(-1.0, py_min(1.0, 1.0 - tolerance / radius)).acos();
        if max_step <= 0.0 {
            8.0
        } else {
            py_max(2.0, py_ceil(sweep / max_step)?)
        }
    };
    let segments = py_min(segments, max_segments as f64);
    let n = segments as usize;
    let mut points = Vec::with_capacity(n + 1);
    for i in 0..=n {
        let a = start + sweep * (i as f64) / segments;
        points.push((cx + radius * a.cos(), cy + radius * a.sin()));
    }
    Ok(points)
}

// ------------------------------------------------------------------------------------ Python API

fn bytes_obj(py: Python<'_>, b: &[u8]) -> PyObject {
    PyBytes::new_bound(py, b).into_any().unbind()
}

/// (geom, [lod1, lod2, lod3]) for one row: importer.to_wkb and importer.lod_geometries.
#[pyfunction]
fn geometry_row(py: Python<'_>, kind: &str, coords: &Bound<'_, PyAny>, srid: u32) -> PyResult<(PyObject, Vec<PyObject>)> {
    let coords = read_coords(coords)?;
    let geom = to_wkb(kind, &coords, srid).map_err(PyValueError::new_err)?;
    let mut lods = Vec::with_capacity(3);
    for tolerance in LOD_TOLERANCES {
        if is_point_kind(kind) {
            lods.push(bytes_obj(py, &geom));
            continue;
        }
        let reduced = simplify_points(&coords, tolerance);
        let required = min_vertices(kind);
        let needed = if kind == "polygon" { required - 1 } else { required };
        if distinct_at_least(&reduced, needed) {
            let b = to_wkb(kind, &reduced, srid).map_err(PyValueError::new_err)?;
            lods.push(bytes_obj(py, &b));
        } else {
            lods.push(py.None());
        }
    }
    Ok((bytes_obj(py, &geom), lods))
}

#[pyfunction]
fn simplify(points: &Bound<'_, PyAny>, tolerance: f64) -> PyResult<Vec<Coord>> {
    Ok(simplify_points(&read_coords(points)?, tolerance))
}

#[pyfunction]
fn bounds(coords: &Bound<'_, PyAny>) -> PyResult<(f64, f64, f64, f64)> {
    let mut min_x = f64::INFINITY;
    let mut min_y = f64::INFINITY;
    let mut max_x = f64::NEG_INFINITY;
    let mut max_y = f64::NEG_INFINITY;
    for (x, y) in read_coords(coords)? {
        min_x = if x < min_x { x } else { min_x };
        min_y = if y < min_y { y } else { min_y };
        max_x = if x > max_x { x } else { max_x };
        max_y = if y > max_y { y } else { max_y };
    }
    Ok((min_x, min_y, max_x, max_y))
}

/// math.hypot(x, y), exported so the tests can compare it with Python's over many values.
#[pyfunction]
fn hypot(x: f64, y: f64) -> f64 {
    py_hypot(x, y)
}

#[pyfunction]
fn tessellate_arc(cx: f64, cy: f64, radius: f64, start_angle: f64, end_angle: f64, tolerance: f64, max_segments: usize) -> PyResult<Vec<Coord>> {
    tessellate(cx, cy, radius, start_angle, end_angle, tolerance, max_segments)
}

#[pymodule]
fn wcad_geom(m: &Bound<'_, PyModule>) -> PyResult<()> {
    m.add_function(wrap_pyfunction!(geometry_row, m)?)?;
    m.add_function(wrap_pyfunction!(simplify, m)?)?;
    m.add_function(wrap_pyfunction!(bounds, m)?)?;
    m.add_function(wrap_pyfunction!(tessellate_arc, m)?)?;
    m.add_function(wrap_pyfunction!(hypot, m)?)?;
    m.add("VERSION", 1)?;
    Ok(())
}
