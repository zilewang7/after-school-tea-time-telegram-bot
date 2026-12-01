/**
 * Harness issue #19: a multipart upload must survive the fetch this process
 * actually uses.
 *
 * src/index.ts routes globalThis.fetch through the npm undici copy, which is
 * what raises its 300s response cap (shared/http-dispatcher.ts). That copy and
 * Node's global FormData class come from two different undici builds: a body of
 * the global class reached the wire as the literal "[object FormData]" with
 * content type text/plain. The OpenAI SDK, whose images.edit uploads the
 * reference images of generate_image(model="gpt"), probes the fetch first and
 * read it as unable to upload, so the request never left the process:
 * `生图失败：The provided fetch function does not support file uploads with the
 * current global FormData class.`
 *
 * Every other offline file runs without the dispatcher, so the suite never saw
 * this; the cases below install it the way production does and then check the
 * bytes the stub receives.
 *
 * Run: npx tsx scripts/offline/http-formdata-upload.mts
 */
import { expect, reportResults, runCase, type CaseResult } from './harness.mts';
import { startStubServer } from './support/stub-server.mts';
import OpenAI, { toFile } from 'openai';

const PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9ZlZkAAAAASUVORK5CYII=';
const PNG_BYTES = Buffer.from(PNG_BASE64, 'base64');

interface StubRequest {
    readonly path: string;
    readonly contentType: string;
    readonly body: Buffer;
}

const stubRequests: StubRequest[] = [];
const stub = await startStubServer();
stub.handle((request, response) => {
    const parts: Buffer[] = [];
    request.on('data', (part: Buffer) => parts.push(part));
    request.on('end', () => {
        const path = new URL(request.url ?? '/', 'http://stub').pathname;
        stubRequests.push({
            path,
            contentType: request.headers['content-type'] ?? '',
            body: Buffer.concat(parts),
        });
        if (path === '/upload') {
            response.writeHead(200, { 'Content-Type': 'text/plain' });
            response.end('uploaded');
            return;
        }
        if (path === '/json') {
            response.writeHead(200, { 'Content-Type': 'application/json' });
            response.end(JSON.stringify({ received: true }));
            return;
        }
        if (path === '/v1/images/edits') {
            response.writeHead(200, { 'Content-Type': 'application/json' });
            response.end(JSON.stringify({ created: 0, data: [{ b64_json: PNG_BASE64 }] }));
            return;
        }
        response.writeHead(400, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ error: { message: `unexpected request to ${path}` } }));
    });
});

// The order src/index.ts uses: the dispatcher first, the platforms (and so the
// SDK clients that capture the global fetch) afterwards
const { installHttpDispatcher } = await import('../../src/shared/http-dispatcher.js');
installHttpDispatcher();

const cases: { name: string; body: () => Promise<void> }[] = [
    {
        name: 'a FormData upload goes out as multipart with its field, file name, media type and bytes',
        body: async () => {
            stubRequests.length = 0;
            const form = new FormData();
            form.append('note', '参考图');
            form.append('file', new Blob([PNG_BYTES], { type: 'image/png' }), 'probe.png');

            const response = await fetch(`${stub.url}/upload`, { method: 'POST', body: form });
            expect(response.ok, `the stub accepts the upload (got ${response.status})`);
            expect((await response.text()) === 'uploaded', 'and its answer comes back');

            const [request] = stubRequests;
            expect(
                request?.contentType.startsWith('multipart/form-data; boundary=') === true,
                `the body is multipart (got ${request?.contentType ?? 'no request'})`
            );
            const wire = request?.body.toString('latin1') ?? '';
            expect(
                wire.includes('name="file"; filename="probe.png"') && wire.includes('Content-Type: image/png'),
                'the file part keeps its name and media type'
            );
            expect(request?.body.includes(PNG_BYTES) === true, 'the picture bytes are in the body');
            expect(
                request?.body.toString('utf8').includes('参考图') === true,
                'the text field keeps its characters'
            );
        },
    },
    {
        name: "the OpenAI SDK's images.edit uploads the reference image instead of refusing it (#19)",
        body: async () => {
            stubRequests.length = 0;
            const client = new OpenAI({ baseURL: `${stub.url}/v1`, apiKey: 'offline-stub' });
            const file = await toFile(PNG_BYTES, 'reference_0.png', { type: 'image/png' });

            const generated = await client.images.edit({
                model: 'gpt-image-2.5-dev',
                image: [file],
                prompt: '把这张图改成油画',
                n: 1,
                size: 'auto',
            });
            expect(
                generated.data?.[0]?.b64_json === PNG_BASE64,
                'the stub picture comes back, so the request was answered'
            );

            const [request] = stubRequests;
            expect(request?.path === '/v1/images/edits', `one images.edit call (got ${request?.path ?? 'no request'})`);
            const wire = request?.body.toString('latin1') ?? '';
            expect(wire.includes('name="image[]"; filename="reference_0.png"'), 'the upload keeps the file name');
            expect(wire.includes('Content-Type: image/png'), 'and its media type');
            expect(request?.body.includes(PNG_BYTES) === true, 'and the reference bytes');
            expect(
                request?.body.toString('utf8').includes('把这张图改成油画') === true,
                'the prompt rides the same multipart body'
            );
        },
    },
    {
        name: 'a JSON request is sent untouched and its response is still readable',
        body: async () => {
            stubRequests.length = 0;
            const payload = JSON.stringify({ model: 'gpt-5.4', input: 'hello' });
            const response = await fetch(`${stub.url}/json`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: payload,
            });
            expect((await response.text()) === '{"received":true}', 'the JSON answer is readable');
            const [request] = stubRequests;
            expect(request?.contentType.startsWith('application/json') === true, `json keeps its type (got ${request?.contentType})`);
            expect(request?.body.toString('utf8') === payload, 'and its exact bytes');
        },
    },
];

const results: CaseResult[] = [];
for (const testCase of cases) {
    results.push(await runCase(testCase.name, testCase.body));
}
await stub.close();
reportResults(results);
