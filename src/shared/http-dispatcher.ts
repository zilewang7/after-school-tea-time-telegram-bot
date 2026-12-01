import { Agent, FormData as UndiciFormData, fetch as undiciFetch } from 'undici';

// Node's built-in fetch aborts a request whose response header takes longer than
// 300s (UND_ERR_HEADERS_TIMEOUT) -- too tight for gs:// large media, where the
// upstream fetches and processes the whole video before it answers. The built-in
// fetch ignores setGlobalDispatcher from this package (it keeps its own copy of
// undici and its own dispatcher), so the global fetch is routed through ours
// instead. Callers still apply their own, tighter timeouts on top.
const RESPONSE_TIMEOUT_MS = 900_000;
const CONNECT_TIMEOUT_MS = 30_000;

const agent = new Agent({
    headersTimeout: RESPONSE_TIMEOUT_MS,
    bodyTimeout: RESPONSE_TIMEOUT_MS,
    connectTimeout: CONNECT_TIMEOUT_MS,
});

/**
 * A request body the global `FormData` class built, in this package's class.
 *
 * The two classes belong to the two undici copies (Node's and this package's):
 * handing the global one to this fetch does not fail, it sends the parts as the
 * literal `[object FormData]` (verified on undici 8.12.4), so an upload arrives
 * empty. The entries are everything the class has to give -- a file keeps its
 * name and media type -- so rebuilding them is lossless.
 */
const toUndiciFormData = (form: FormData): UndiciFormData => {
    const rebuilt = new UndiciFormData();
    for (const [field, value] of form.entries()) rebuilt.append(field, value);
    return rebuilt;
};

type UndiciInit = NonNullable<Parameters<typeof undiciFetch>[1]>;

/** One request's init: the agent, and the caller's body in the class this fetch knows */
const undiciInitOf = (init: UndiciInit | undefined): UndiciInit => {
    const body = init?.body;
    const converted = body instanceof FormData ? toUndiciFormData(body) : body;
    return { ...init, body: converted, dispatcher: agent };
};

export const installHttpDispatcher = (): void => {
    // The two fetch typings come from different implementations, so one cast is
    // unavoidable here; the call shape is identical.
    const patchedFetch = Object.assign(
        (input: Parameters<typeof undiciFetch>[0], init?: Parameters<typeof undiciFetch>[1]) =>
            undiciFetch(input, undiciInitOf(init)),
        {
            // SDKs feature-detect multipart uploads by encoding a global
            // `FormData` with the Response of the fetch they were given
            // (openai-node's supportsFormData, harness issue #19). This fetch
            // does send that body, and the native Response is the constructor
            // that can encode it; without it a probe reads "unsupported" and
            // the SDK refuses to upload before anything leaves the process.
            Response,
        }
    ) as typeof fetch;

    globalThis.fetch = patchedFetch;
};
