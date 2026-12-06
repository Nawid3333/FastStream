// @ts-check
// A throwaway TLS certificate for the benchmark's HTTP/2 servers, made in memory at each run (never
// written to disk): an ECDSA P-256 key and a self-signed X.509 v3 certificate for the loopback
// addresses the servers listen on. Firefox takes it through WebDriver's acceptInsecureCerts.
import crypto from 'node:crypto';

/**
 * @param {number} tag
 * @param {Buffer} body
 * @return {Buffer}
 */
function der(tag, body) {
  const length = body.length;
  let head;
  if (length < 0x80) {
    head = Buffer.from([tag, length]);
  } else {
    const bytes = [];
    for (let rest = length; rest > 0; rest >>= 8) bytes.unshift(rest & 0xff);
    head = Buffer.from([tag, 0x80 | bytes.length, ...bytes]);
  }
  return Buffer.concat([head, body]);
}

/** @param {...Buffer} parts @return {Buffer} */
const sequence = (...parts) => der(0x30, Buffer.concat(parts));

/**
 * @param {string} dotted
 * @return {Buffer}
 */
function oid(dotted) {
  const [first, second, ...rest] = dotted.split('.').map(Number);
  const bytes = [first * 40 + second];
  for (const value of rest) {
    const groups = [value & 0x7f];
    for (let left = value >> 7; left > 0; left >>= 7) groups.unshift(0x80 | (left & 0x7f));
    bytes.push(...groups);
  }
  return der(0x06, Buffer.from(bytes));
}

/**
 * @param {Date} date
 * @return {Buffer} UTCTime (years 1950-2049).
 */
function utcTime(date) {
  const text = date.toISOString().replace(/[-:T]/g, '').slice(2, 14) + 'Z';
  return der(0x17, Buffer.from(text, 'ascii'));
}

/**
 * @param {string} commonName
 * @return {Buffer}
 */
function name(commonName) {
  return sequence(der(0x31, sequence(oid('2.5.4.3'), der(0x0c, Buffer.from(commonName, 'utf8')))));
}

/**
 * @param {{ips: string[], dnsNames?: string[], days?: number}} options
 * @return {{key: string, cert: string}} PEM.
 */
export function selfSignedCert({ips, dnsNames = [], days = 2}) {
  const {privateKey, publicKey} = crypto.generateKeyPairSync('ec', {namedCurve: 'P-256'});
  const ecdsaWithSha256 = sequence(oid('1.2.840.10045.4.3.2'));
  const subject = name('FastStream benchmark');
  const now = Date.now();
  // Positive and minimal, as DER wants: the top bit clear, the next one set.
  const serial = crypto.randomBytes(16);
  serial[0] = (serial[0] & 0x7f) | 0x40;
  const altNames = [
    ...ips.map((ip) => der(0x87, Buffer.from(ip.split('.').map(Number)))),
    ...dnsNames.map((dns) => der(0x82, Buffer.from(dns, 'ascii'))),
  ];
  const subjectAltName = sequence(oid('2.5.29.17'), der(0x04, sequence(...altNames)));
  const tbs = sequence(
      der(0xa0, der(0x02, Buffer.from([2]))),
      der(0x02, serial),
      ecdsaWithSha256,
      subject,
      sequence(utcTime(new Date(now - 60 * 60 * 1000)), utcTime(new Date(now + days * 24 * 60 * 60 * 1000))),
      subject,
      publicKey.export({type: 'spki', format: 'der'}),
      der(0xa3, sequence(subjectAltName)),
  );
  const signature = crypto.sign('sha256', tbs, privateKey);
  const certificate = sequence(tbs, ecdsaWithSha256, der(0x03, Buffer.concat([Buffer.from([0]), signature])));
  const lines = certificate.toString('base64').match(/.{1,64}/g) || [];
  return {
    key: /** @type {string} */ (privateKey.export({type: 'pkcs8', format: 'pem'})),
    cert: `-----BEGIN CERTIFICATE-----\n${lines.join('\n')}\n-----END CERTIFICATE-----\n`,
  };
}
