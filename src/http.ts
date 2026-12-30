import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { registerCompactTools } from './compact.js';
import type { Config } from './config.js';
import { log } from './log.js';
import type { OAuthServer } from './oauth.js';
import { FAVICON_ICO, FAVICON_PNG, homePage } from './pages.js';
import { API_VERSION, COMPONENT_SCHEMAS, OPERATIONS } from './operations.generated.js';
import { PanelClient } from './panel.js';
import type { Grant } from './store.js';
import { registerTools } from './tools.js';
import { VERSION } from './version.js';

const MAX_SESSIONS = 100;
const SESSION_IDLE_MS = 60 * 60_000;
const MAX_BODY_BYTES = 4 * 1024 * 1024;

interface Session {
    server: McpServer;
    transport: StreamableHTTPServerTransport;
    grantId: string;
    lastActivityAt: number;
}

const CORS_HEADERS = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
    'Access-Control-Allow-Headers':
        'Authorization, Content-Type, Mcp-Session-Id, Mcp-Protocol-Version, Last-Event-ID',
    'Access-Control-Expose-Headers': 'Mcp-Session-Id, WWW-Authenticate',
};

function sendJson(response: ServerResponse, status: number, body: unknown): void {
    response.writeHead(status, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify(body));
}

function header(request: IncomingMessage, name: string): string | undefined {
    const value = request.headers[name];
    return Array.isArray(value) ? value[0] : value;
}

function createMcpServer(config: Config, panel: PanelClient, grant: Grant): McpServer {
    const readOnly = config.readOnly || grant.readOnly;
    const compact = config.compactTools;
    const server = new McpServer(
        {
            name: 'rwmcp',
            title: 'Remnawave',
            version: VERSION,
            icons: [{ src: `${config.publicUrl}/favicon.png`, mimeType: 'image/png', sizes: ['192x192'] }],
        },
        {
            instructions:
                `Tools for the Remnawave panel API ${API_VERSION}. ` +
                (compact
                    ? 'Find an operation with search, then run it with the tool named in the result. '
                    : 'Each tool is one API endpoint. ') +
                'A 403 error means the panel API token has no scope for that endpoint.' +
                (readOnly ? ' This connection is read-only.' : ''),
        },
    );
    const register = compact ? registerCompactTools : registerTools;
    register(server, panel, OPERATIONS, COMPONENT_SCHEMAS, {
        readOnly,
        redactSecrets: config.redactSecrets,
    });
    return server;
}

export async function startHttpServer(config: Config, oauth: OAuthServer): Promise<Server> {
    const panel = new PanelClient(config);
    const sessions = new Map<string, Session>();

    const closeSession = (session: Session) => {
        if (session.transport.sessionId) sessions.delete(session.transport.sessionId);
        void session.server.close().catch(() => undefined);
    };
    const cleanup = setInterval(() => {
        const now = Date.now();
        for (const session of sessions.values()) {
            if (now - session.lastActivityAt > SESSION_IDLE_MS) closeSession(session);
        }
    }, 60_000);
    cleanup.unref();

    const handleMcp = async (request: IncomingMessage, response: ServerResponse) => {
        const authorization = header(request, 'authorization');
        const grant = oauth.authenticate(authorization);
        if (!grant) {
            response.setHeader(
                'WWW-Authenticate',
                `Bearer resource_metadata="${oauth.resourceMetadataUrl}"${authorization ? ', error="invalid_token"' : ''}`,
            );
            sendJson(response, 401, { error: 'unauthorized' });
            return;
        }
        if (Number(header(request, 'content-length') ?? 0) > MAX_BODY_BYTES) {
            sendJson(response, 413, { error: 'Request body is too large' });
            return;
        }

        const sessionId = header(request, 'mcp-session-id');
        if (sessionId) {
            const session = sessions.get(sessionId);
            if (!session || session.grantId !== grant.id) {
                sendJson(response, 404, { error: 'Unknown MCP session' });
                return;
            }
            session.lastActivityAt = Date.now();
            await session.transport.handleRequest(request, response);
            return;
        }

        if (sessions.size >= MAX_SESSIONS) {
            const oldest = [...sessions.values()].sort((a, b) => a.lastActivityAt - b.lastActivityAt)[0];
            closeSession(oldest);
        }

        const server = createMcpServer(config, panel, grant);
        const session: Session = {
            server,
            transport: new StreamableHTTPServerTransport({
                sessionIdGenerator: randomUUID,
                enableJsonResponse: true,
                onsessioninitialized: (id) => {
                    sessions.set(id, session);
                },
            }),
            grantId: grant.id,
            lastActivityAt: Date.now(),
        };
        session.transport.onclose = () => {
            if (session.transport.sessionId) sessions.delete(session.transport.sessionId);
        };
        await server.connect(session.transport);
        await session.transport.handleRequest(request, response);
        if (!session.transport.sessionId) void server.close().catch(() => undefined);
    };

    const httpServer = createServer(async (request, response) => {
        let url: URL;
        try {
            url = new URL(request.url ?? '/', 'http://localhost');
        } catch {
            sendJson(response, 400, { error: 'Invalid URL' });
            return;
        }
        try {
            if (request.method === 'OPTIONS') {
                response.writeHead(204, CORS_HEADERS);
                response.end();
                return;
            }
            for (const [name, value] of Object.entries(CORS_HEADERS)) response.setHeader(name, value);

            if (url.pathname === '/healthz') return sendJson(response, 200, { status: 'ok' });
            if (url.pathname === '/favicon.png' || url.pathname === '/favicon.ico') {
                const ico = url.pathname === '/favicon.ico';
                response.writeHead(200, {
                    'Content-Type': ico ? 'image/x-icon' : 'image/png',
                    'Cache-Control': 'public, max-age=86400',
                });
                response.end(ico ? FAVICON_ICO : FAVICON_PNG);
                return;
            }
            if (url.pathname === '/' && (request.method === 'GET' || request.method === 'HEAD')) {
                response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
                response.end(homePage());
                return;
            }
            if (url.pathname === '/mcp') return await handleMcp(request, response);
            if (await oauth.handle(request, response, url)) return;
            sendJson(response, 404, { error: 'Not found' });
        } catch (error) {
            log('request_failed', {
                path: url.pathname,
                error: error instanceof Error ? error.message : String(error),
            });
            if (!response.headersSent) sendJson(response, 500, { error: 'Internal error' });
            else response.end();
        }
    });
    httpServer.on('close', () => {
        clearInterval(cleanup);
        for (const session of [...sessions.values()]) closeSession(session);
    });

    await new Promise<void>((resolve, reject) => {
        httpServer.once('error', reject);
        httpServer.listen(config.port, '0.0.0.0', () => resolve());
    });
    return httpServer;
}
