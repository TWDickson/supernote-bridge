/* The one HTTP call the API client needs. The plugin answers it with
   Obsidian's `requestUrl` (no CORS, same on mobile); the headless runner with
   Node's `fetch`. Never throws on an HTTP status, only on a network failure. */

export interface HttpRequest {
	url: string;
	method?: "GET" | "POST";
	contentType?: string;
	headers?: Record<string, string>;
	body?: string;
}

export interface HttpResponse {
	status: number;
	/** The parsed body, or undefined when it isn't JSON. */
	json: unknown;
}

export type HttpClient = (request: HttpRequest) => Promise<HttpResponse>;
