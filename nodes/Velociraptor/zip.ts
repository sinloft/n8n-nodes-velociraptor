import { randomBytes } from 'crypto';

// Minimal single-file ZIP writer with ZipCrypto (traditional PKWARE) encryption.
// ZipCrypto is weak cryptography — it exists here so malware samples can be
// handled safely by AV/EDR-protected tooling (convention: password "infected"),
// not to protect confidential data.

const CRC32_TABLE: Uint32Array = (() => {
	const t = new Uint32Array(256);
	for (let i = 0; i < 256; i++) {
		let c = i;
		for (let j = 0; j < 8; j++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
		t[i] = c >>> 0;
	}
	return t;
})();

export function crc32(buf: Buffer): number {
	let crc = 0xffffffff;
	for (let i = 0; i < buf.length; i++) crc = (CRC32_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8)) >>> 0;
	return ~crc >>> 0;
}

export function buildEncryptedZip(filename: string, data: Buffer, password: string, now = new Date()): Buffer {
	const crc = crc32(data);

	let key0 = 305419896;
	let key1 = 591751049;
	let key2 = 878082192;
	const updateKeys = (b: number): void => {
		key0 = (CRC32_TABLE[(key0 ^ b) & 0xff] ^ (key0 >>> 8)) >>> 0;
		key1 = (Math.imul((key1 + (key0 & 0xff)) >>> 0, 134775813) + 1) >>> 0;
		key2 = (CRC32_TABLE[(key2 ^ (key1 >>> 24)) & 0xff] ^ (key2 >>> 8)) >>> 0;
	};
	const encryptInto = (src: Buffer, dst: Buffer, dstOffset: number): void => {
		for (let i = 0; i < src.length; i++) {
			const t = (key2 | 2) >>> 0;
			const k = (Math.imul(t, t ^ 1) >>> 8) & 0xff;
			const b = src[i];
			dst[dstOffset + i] = b ^ k;
			updateKeys(b);
		}
	};

	for (const c of Buffer.from(password, 'utf8')) updateKeys(c);

	// 12-byte encryption header: 11 random bytes + high byte of the CRC (password check byte).
	const header = randomBytes(12);
	header[11] = (crc >>> 24) & 0xff;
	const payload = Buffer.alloc(12 + data.length);
	encryptInto(header, payload, 0);
	encryptInto(data, payload, 12);

	const dosTime = ((now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1)) >>> 0;
	const dosDate = (((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate()) >>> 0;
	const name = Buffer.from(filename, 'utf8');
	const flags = 0x0001 | 0x0800; // encrypted | UTF-8 file name

	const lfh = Buffer.alloc(30 + name.length);
	lfh.writeUInt32LE(0x04034b50, 0);
	lfh.writeUInt16LE(20, 4); // version needed
	lfh.writeUInt16LE(flags, 6);
	lfh.writeUInt16LE(0, 8); // stored
	lfh.writeUInt16LE(dosTime, 10);
	lfh.writeUInt16LE(dosDate, 12);
	lfh.writeUInt32LE(crc, 14);
	lfh.writeUInt32LE(payload.length, 18);
	lfh.writeUInt32LE(data.length, 22);
	lfh.writeUInt16LE(name.length, 26);
	lfh.writeUInt16LE(0, 28);
	name.copy(lfh, 30);

	const cdh = Buffer.alloc(46 + name.length);
	cdh.writeUInt32LE(0x02014b50, 0);
	cdh.writeUInt16LE(20, 4); // version made by
	cdh.writeUInt16LE(20, 6); // version needed
	cdh.writeUInt16LE(flags, 8);
	cdh.writeUInt16LE(0, 10);
	cdh.writeUInt16LE(dosTime, 12);
	cdh.writeUInt16LE(dosDate, 14);
	cdh.writeUInt32LE(crc, 16);
	cdh.writeUInt32LE(payload.length, 20);
	cdh.writeUInt32LE(data.length, 24);
	cdh.writeUInt16LE(name.length, 28);
	// extra, comment, disk start, internal attr, external attr, local header offset: all 0
	name.copy(cdh, 46);

	const eocd = Buffer.alloc(22);
	eocd.writeUInt32LE(0x06054b50, 0);
	eocd.writeUInt16LE(1, 8);
	eocd.writeUInt16LE(1, 10);
	eocd.writeUInt32LE(cdh.length, 12);
	eocd.writeUInt32LE(lfh.length + payload.length, 16);

	return Buffer.concat([lfh, payload, cdh, eocd]);
}
