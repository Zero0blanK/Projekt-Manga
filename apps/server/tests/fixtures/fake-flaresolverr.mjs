// A stand-in for FlareSolverr in tests: listens where the HOST and PORT environment
// variables say, as the real one does, and answers its health check.
import http from 'node:http';

const server = http.createServer((request, response) => {
  if (request.url === '/health') {
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ status: 'ok' }));
    return;
  }
  response.writeHead(404).end();
});
server.listen(Number(process.env.PORT), process.env.HOST, () => {
  console.log(`fake FlareSolverr on ${process.env.HOST}:${process.env.PORT}`);
});
