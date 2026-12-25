import WebSocket from "ws";

// Fiber replays pending requests on subscribe. No event data goes to the
// signer. A missed event, disconnect or unsupported listener falls back to RPC.
export function waitForSigning(channelId, token, port = 8229) {
  return new Promise(resolve => {
    const socket = new WebSocket("ws://127.0.0.1:" + port, {
      headers: { Authorization: "Bearer " + token }, followRedirects: false,
      handshakeTimeout: 300, perMessageDeflate: false, maxPayload: 262_144,
    });
    const timer = setTimeout(done, 300);
    let subscription;
    function done(matched = false) {
      clearTimeout(timer);
      if (socket.readyState < WebSocket.CLOSING) socket.terminate();
      resolve(matched === true);
    }
    socket.on("error", done).once("close", done);
    socket.once("open", () => socket.send(JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "subscribe", params: ["channel_signing", { channel_ids: [channelId] }],
    })));
    socket.on("message", data => {
      let message;
      try { message = JSON.parse(data.toString()); }
      catch { return done(); }
      if (message?.jsonrpc !== "2.0" || message.error) return done();
      if (subscription === undefined) {
        if (message.id !== 1 || !(typeof message.result === "string" || Number.isSafeInteger(message.result))) return done();
        subscription = message.result;
        return;
      }
      const event = message.params?.result;
      if (message.method !== "subscribe" || message.params?.subscription !== subscription ||
          event?.data?.channel_id !== channelId) return;
      if (event.type === "removed" || (event.type === "channel_signing" &&
          ["SignatureRequired", "NoSignatureRequired"].includes(event.data.status?.type))) done(true);
    });
  });
}
