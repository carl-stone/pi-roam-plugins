import { connect } from "node:net";
import type { Transport, TransportEvents } from "@earendil-works/pi-roam/v1/worker";

// The parent consumes the slot, the socket-activated service consumes the token.
// Local admission sockets for workers supply the slot themselves.
export function stream(
	socket: string,
	prefix: string,
	token: string,
	events: TransportEvents,
	signal: AbortSignal,
): Promise<Transport> {
	return new Promise((resolve, reject) => {
		const channel = connect({ path: socket, signal });
		let opened = false;
		const closed = Promise.withResolvers<void>();
		channel.on("error", () => {});
		channel.once("close", () => {
			closed.resolve();
			if (opened) events.end("Hydra disconnected");
			else reject(new Error("Hydra parent unavailable"));
		});
		channel.on("connect", () => {
			opened = true;
			channel.write(`${prefix}${token}\n`);
			channel.on("data", (chunk) => events.data(chunk));
			resolve({
				write: (bytes) => channel.write(bytes),
				close: () => {
					channel.destroy();
					return closed.promise;
				},
			});
		});
	});
}
