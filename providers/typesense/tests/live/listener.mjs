// Stands in for the model of another service inside the server's own network: it answers in the form of an embedding,
// and keeps what it was sent until it is asked for that.
import { createServer } from "node:http";

const heard = [];

createServer((request, response) => {
  let body = "";
  request
    .on("data", (part) => (body += part))
    .on("end", () => {
      response.setHeader("content-type", "application/json");
      if (request.url === "/seen") {
        response.end(JSON.stringify(heard.splice(0)));
        return;
      }
      heard.push({ path: request.url, body });
      const inputs = [JSON.parse(body).input].flat();
      const data = inputs.map((text, index) => ({
        object: "embedding",
        index,
        embedding: [String(text).length % 7, 1, 0.5, 0.25],
      }));
      response.end(JSON.stringify({ object: "list", model: "m", usage: { prompt_tokens: 1, total_tokens: 1 }, data }));
    });
}).listen(9100, "127.0.0.1");
