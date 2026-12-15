const http = require('http');
const fs = require('fs');
const path = require('path');

const dir = 'C:\\Users\\mahesaa\\OneDrive\\Documents\\source code and bin file\\gateway';
const port = 8000;

const server = http.createServer((req, res) => {
  const filename = decodeURIComponent(req.url.replace(/^\//, ''));
  const filePath = path.join(dir, filename);

  if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
    console.log(`[HTTP 200] Serving: ${filename} to ${req.socket.remoteAddress}`);
    res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
    fs.createReadStream(filePath).pipe(res);
  } else {
    console.log(`[HTTP 404] Not found: ${filename}`);
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not Found\n');
  }
});

server.listen(port, '0.0.0.0', () => {
  console.log(`File server is LIVE on http://192.168.11.143:${port}`);
  console.log(`Serving from: ${dir}`);
});
