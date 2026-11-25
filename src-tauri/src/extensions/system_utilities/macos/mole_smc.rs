use std::{ffi::c_void, mem::size_of};

const SMC_CALL: u32 = 2;
const READ_BYTES: u8 = 5;
const READ_KEY_INFO: u8 = 9;

#[repr(C)]
#[derive(Default)]
struct SmcFrame {
    key: u32,
    _version_and_power_limits: [u8; 24],
    data_size: u32,
    data_type: u32,
    _attributes: [u8; 4],
    result: u8,
    _status: u8,
    operation: u8,
    _padding: u8,
    _data32: u32,
    bytes: [u8; 32],
}

// AppleSMC uses the same 80-byte IOKit frame on Intel and Apple Silicon.
const _: () = assert!(size_of::<SmcFrame>() == 80);

#[link(name = "IOKit", kind = "framework")]
unsafe extern "C" {
    static mach_task_self_: u32;
    fn IOServiceMatching(name: *const std::ffi::c_char) -> *mut c_void;
    fn IOServiceGetMatchingService(port: u32, matching: *mut c_void) -> u32;
    fn IOServiceOpen(service: u32, owning_task: u32, kind: u32, connection: *mut u32) -> i32;
    fn IOObjectRelease(object: u32) -> i32;
    fn IOServiceClose(connection: u32) -> i32;
    fn IOConnectCallStructMethod(
        connection: u32,
        selector: u32,
        input: *const SmcFrame,
        input_size: usize,
        output: *mut SmcFrame,
        output_size: *mut usize,
    ) -> i32;
}

pub(super) struct AppleSmc(u32);

impl AppleSmc {
    pub(super) fn open() -> Option<Self> {
        // IOServiceGetMatchingService consumes the matching dictionary.
        let matching = unsafe { IOServiceMatching(c"AppleSMC".as_ptr()) };
        if matching.is_null() {
            return None;
        }
        let service = unsafe { IOServiceGetMatchingService(0, matching) };
        if service == 0 {
            return None;
        }
        let mut connection = 0;
        let status = unsafe { IOServiceOpen(service, mach_task_self_, 0, &mut connection) };
        unsafe { IOObjectRelease(service) };
        (status == 0 && connection != 0).then(|| Self(connection))
    }

    pub(super) fn fan_rpms(&self) -> Option<Vec<Option<f64>>> {
        let (kind, bytes, len) = self.read(*b"FNum")?;
        if &kind != b"ui8 " || len != 1 || bytes[0] > 16 {
            return None;
        }
        Some(
            b"0123456789ABCDEF"[..usize::from(bytes[0])]
                .iter()
                .map(|&index| {
                    let (kind, bytes, len) = self.read([b'F', index, b'A', b'c'])?;
                    decode_rpm(&kind, &bytes[..len])
                })
                .collect(),
        )
    }

    fn read(&self, key: [u8; 4]) -> Option<([u8; 4], [u8; 32], usize)> {
        let key = u32::from_be_bytes(key);
        let info = self.call(SmcFrame {
            key,
            operation: READ_KEY_INFO,
            ..SmcFrame::default()
        })?;
        let len = info.data_size as usize;
        if !(1..=info.bytes.len()).contains(&len) {
            return None;
        }
        let data = self.call(SmcFrame {
            key,
            data_size: info.data_size,
            operation: READ_BYTES,
            ..SmcFrame::default()
        })?;
        Some((info.data_type.to_be_bytes(), data.bytes, len))
    }

    fn call(&self, input: SmcFrame) -> Option<SmcFrame> {
        let mut output = SmcFrame::default();
        let mut size = size_of::<SmcFrame>();
        // Both pointers refer to initialized frames of the sizes supplied.
        let status = unsafe {
            IOConnectCallStructMethod(
                self.0,
                SMC_CALL,
                &input,
                size_of::<SmcFrame>(),
                &mut output,
                &mut size,
            )
        };
        (status == 0 && size == size_of::<SmcFrame>() && output.result == 0).then_some(output)
    }
}

impl Drop for AppleSmc {
    fn drop(&mut self) {
        unsafe { IOServiceClose(self.0) };
    }
}

fn decode_rpm(kind: &[u8; 4], bytes: &[u8]) -> Option<f64> {
    let rpm = match (kind, bytes) {
        (b"flt ", [a, b, c, d]) => f64::from(f32::from_le_bytes([*a, *b, *c, *d])),
        (b"fpe2", [a, b]) => f64::from(u16::from_be_bytes([*a, *b])) / 4.0,
        _ => return None,
    };
    (rpm.is_finite() && rpm >= 0.0).then_some(rpm)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decodes_fan_readings_for_both_encodings_and_preserves_a_stopped_fan() {
        assert_eq!(decode_rpm(b"flt ", &1308.5_f32.to_le_bytes()), Some(1308.5));
        assert_eq!(decode_rpm(b"fpe2", &5200_u16.to_be_bytes()), Some(1300.0));
        assert_eq!(decode_rpm(b"flt ", &[0; 4]), Some(0.0));
        assert_eq!(decode_rpm(b"flt ", &f32::NAN.to_le_bytes()), None);
        assert_eq!(decode_rpm(b"flt ", &(-1_f32).to_le_bytes()), None);
        assert_eq!(decode_rpm(b"flt ", &[0; 2]), None);
    }
}
