import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

type TextContent = {
	type?: string;
	text?: string;
};

type JsonRpcResponse = {
	jsonrpc?: string;
	id?: string | number | null;
	result?: {
		content?: TextContent[];
	};
	error?: unknown;
};

const MCP_URL = "http://localhost/mcp";
const CONCURRENT_CALLS = 20;

function callGreet(name: string, id: number): Promise<Response> {
	return exports.default.fetch(MCP_URL, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Accept: "application/json, text/event-stream",
			Host: "localhost",
		},
		body: JSON.stringify({
			jsonrpc: "2.0",
			id,
			method: "tools/call",
			params: {
				name: "greet",
				arguments: { name },
			},
		}),
	});
}

async function readJsonRpcResponse(response: Response): Promise<JsonRpcResponse> {
	const text = await response.text();
	const contentType = response.headers.get("content-type") ?? "";

	if (contentType.includes("text/event-stream")) {
		const dataLines: string[] = [];

		for (const line of text.split(/\r?\n/)) {
			if (line.startsWith("data:")) {
				dataLines.push(line.slice("data:".length).trim());
			}
		}

		const payload = dataLines.at(-1);
		if (payload === undefined || payload === "" || payload === "[DONE]") {
			throw new Error(`No JSON-RPC data event in SSE response: ${text}`);
		}

		return JSON.parse(payload) as JsonRpcResponse;
	}

	return JSON.parse(text) as JsonRpcResponse;
}

function getTextContent(response: JsonRpcResponse): string {
	const text = response.result?.content?.find(
		(block) => block.type === "text",
	)?.text;

	if (typeof text !== "string") {
		throw new Error(`No text content in tools/call response: ${JSON.stringify(response)}`);
	}

	return text;
}

describe("greet statelessness", () => {
	it("sends 20 concurrent tools/call requests with different names and keeps each response scoped to its own name", async () => {
		const names = Array.from(
			{ length: CONCURRENT_CALLS },
			(_, index) => `user-${index + 1}`,
		);

		const results = await Promise.all(
			names.map(async (name, index) => {
				const response = await callGreet(name, index + 1);

				expect(response.status, await response.clone().text()).toBe(200);

				const rpc = await readJsonRpcResponse(response);
				const text = getTextContent(rpc);

				return { name, text };
			}),
		);

		expect(results).toHaveLength(CONCURRENT_CALLS);

		for (const [index, result] of results.entries()) {
			expect(result.name).toBe(names[index]);
			expect(result.text).toBe(`Hello, ${result.name}!`);
		}
	});
});
