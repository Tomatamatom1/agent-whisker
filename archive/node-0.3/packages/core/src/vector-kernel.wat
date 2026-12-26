(module
  (memory (export "memory") 1)
  ;; out[i] = (sum over j of q[j] * rows[i][j]) * inv[i], for n rows of dim signed bytes each; dim is a multiple of 16.
  ;; q, rows, inv and out are byte offsets in memory; inv and out hold n little-endian float32 values.
  (func (export "dot8") (param $q i32) (param $rows i32) (param $n i32) (param $dim i32) (param $inv i32) (param $out i32)
    (local $i i32) (local $j i32) (local $row i32) (local $acc v128) (local $a v128) (local $b v128)
    (local.set $row (local.get $rows))
    (block $done
      (loop $each
        (br_if $done (i32.ge_u (local.get $i) (local.get $n)))
        (local.set $acc (v128.const i32x4 0 0 0 0))
        (local.set $j (i32.const 0))
        (loop $lane
          (local.set $a (v128.load align=1 (i32.add (local.get $q) (local.get $j))))
          (local.set $b (v128.load align=1 (i32.add (local.get $row) (local.get $j))))
          (local.set $acc
            (i32x4.add (local.get $acc)
              (i32x4.add
                (i32x4.extadd_pairwise_i16x8_s (i16x8.extmul_low_i8x16_s (local.get $a) (local.get $b)))
                (i32x4.extadd_pairwise_i16x8_s (i16x8.extmul_high_i8x16_s (local.get $a) (local.get $b))))))
          (local.set $j (i32.add (local.get $j) (i32.const 16)))
          (br_if $lane (i32.lt_u (local.get $j) (local.get $dim))))
        (f32.store align=1 (i32.add (local.get $out) (i32.shl (local.get $i) (i32.const 2)))
          (f32.mul
            (f32.convert_i32_s
              (i32.add
                (i32.add (i32x4.extract_lane 0 (local.get $acc)) (i32x4.extract_lane 1 (local.get $acc)))
                (i32.add (i32x4.extract_lane 2 (local.get $acc)) (i32x4.extract_lane 3 (local.get $acc)))))
            (f32.load align=1 (i32.add (local.get $inv) (i32.shl (local.get $i) (i32.const 2))))))
        (local.set $row (i32.add (local.get $row) (local.get $dim)))
        (local.set $i (i32.add (local.get $i) (i32.const 1)))
        (br $each))))
)
