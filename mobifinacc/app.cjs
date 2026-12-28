// The start file for cPanel's "Setup Node.js App", which loads it with require().
const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 22 || (major === 22 && minor < 13)) throw new Error(`EKBN MobiFinAcc App needs Node.js 22.13 or later. This is ${process.version}. Choose a newer version in cPanel.`);
import('./server/main.js').catch((e) => { console.error(e); process.exit(1); });
