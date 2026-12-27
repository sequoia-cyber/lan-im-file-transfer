import { ensureCertificate } from '../src/cert.js';
import { loadConfig } from '../src/config.js';

const config = loadConfig();
ensureCertificate(config);
console.log(`证书已生成：${config.certFile}`);
console.log(`私钥已生成：${config.keyFile}`);
