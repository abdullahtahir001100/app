use bytes::{BufMut, BytesMut};

pub const MAGIC0: u8 = 0x5a;
pub const MAGIC1: u8 = 0x56;
pub const VERSION: u8 = 1;
pub const HEADER_SIZE: usize = 17;

pub const MSG_HEARTBEAT: u8 = 0x01;
pub const MSG_HEARTBEAT_ACK: u8 = 0x02;
pub const MSG_AUTH: u8 = 0x03;
pub const MSG_AUTH_OK: u8 = 0x04;
pub const MSG_AUTH_FAIL: u8 = 0x05;
pub const MSG_MEDIA_FRAME: u8 = 0x40;

pub fn is_zv_frame(buf: &[u8]) -> bool {
    buf.len() >= HEADER_SIZE && buf[0] == MAGIC0 && buf[1] == MAGIC1
}

pub fn decode_zv_frame(buf: &[u8]) -> Option<(u8, u64, &[u8])> {
    if !is_zv_frame(buf) {
        return None;
    }
    let msg_type = buf[3];
    let seq = u64::from_le_bytes(buf[5..13].try_into().ok()?);
    let len = u32::from_le_bytes(buf[13..17].try_into().ok()?) as usize;
    if buf.len() < HEADER_SIZE + len {
        return None;
    }
    Some((msg_type, seq, &buf[HEADER_SIZE..HEADER_SIZE + len]))
}

pub fn encode_zv_frame(msg_type: u8, seq: u64, payload: &[u8]) -> Vec<u8> {
    let mut out = BytesMut::with_capacity(HEADER_SIZE + payload.len());
    out.put_u8(MAGIC0);
    out.put_u8(MAGIC1);
    out.put_u8(VERSION);
    out.put_u8(msg_type);
    out.put_u8(0); // flags
    out.put_u64_le(seq);
    out.put_u32_le(payload.len() as u32);
    out.put_slice(payload);
    out.to_vec()
}
