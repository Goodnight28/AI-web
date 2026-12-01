import type { FastifyInstance } from 'fastify';

const filename = /^(?:AI-web-(?:\d+\.\d+\.\d+-mac-arm64\.zip|Connect(?:-\d+\.\d+\.\d+)?-mac-arm64\.dmg(?:\.sha256)?)|connect-mac-arm64\.json|ai-web-mac-arm64-update\.json)$/;
export const DESKTOP_DOWNLOAD_ROUTE = '/downloads/:filename';

export function registerDesktopDownloads(app: FastifyInstance, directory: string) {
  // DMGs may begin with a zlib header. The compression plugin can pass those
  // bytes through while still advertising gzip, which breaks reverse proxies.
  // Serve release artifacts byte-for-byte, with normal static range support.
  app.get<{ Params: { filename: string } }>(DESKTOP_DOWNLOAD_ROUTE, { compress: false }, (request, reply) => {
    if (!filename.test(request.params.filename)) return reply.code(404).send({ error: 'not found' });
    return reply.header('cache-control', 'no-cache').sendFile(request.params.filename, directory);
  });
}
