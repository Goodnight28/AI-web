import type { FastifyInstance } from 'fastify';
import WebSocket from 'ws';
import { ComputerManager, ComputerError } from './manager.ts';
import { ComputerPeer, MAX_FRAME_BYTES, bindingTargets } from './protocol.ts';

function errorReply(reply: any, error: unknown) {
  return reply.code(error instanceof ComputerError ? error.status : 503).send({ error: error instanceof Error ? error.message : 'Компьютер недоступен' });
}
export function registerComputerRoutes(app: FastifyInstance, manager: ComputerManager,
  connectToVpsChat?: (sessionId: string, value: unknown) => Promise<unknown>) {
  app.get('/api/computers', async () => ({ computers: manager.list() }));
  app.post('/api/computers/:id/enabled', async (req, reply) => {
    try {
      const enabled = (req.body as any)?.enabled;
      if (typeof enabled !== 'boolean') return reply.code(400).send({ error: 'Укажите enabled' });
      manager.setEnabled((req.params as any).id, enabled);
      return { computers: manager.list() };
    } catch (error) { return errorReply(reply, error); }
  });
  app.get('/api/sessions/:id/computer', async (req) => {
    const id = (req.params as any).id;
    const binding = manager.forSession(id);
    return { binding: binding ? manager.describe(binding) : null, pending: manager.pending(id) };
  });
  app.post('/api/sessions/:id/computer', async (req, reply) => {
    const id = (req.params as any).id;
    try {
      const computer = connectToVpsChat && !manager.forSession(id)
        ? await connectToVpsChat(id, req.body)
        : await manager.update(id, req.body);
      return { computer };
    }
    catch (error) { return errorReply(reply, error); }
  });
  app.post('/api/sessions/:id/computer/transfer', async (req, reply) => {
    try { return await manager.transfer((req.params as any).id, req.body); }
    catch (error) { return errorReply(reply, error); }
  });
  app.get('/api/sessions/:id/computer/file', async (req, reply) => {
    const binding = manager.forSession((req.params as any).id);
    if (!binding) return reply.code(404).send({ error: 'У чата нет подключённого компьютера' });
    try {
      const path = (req.query as any).path;
      if (typeof path !== 'string') return reply.code(400).send({ error: 'Укажите путь файла' });
      const computerId = (req.query as any).computerId;
      const result = await manager.call(binding.id, 'read_file', { path, ...(computerId !== undefined ? { computerId } : {}) }, crypto.randomUUID());
      if (result.isError) return reply.code(400).send({ error: result.content[0]?.text });
      return { ...JSON.parse(String(result.content[0]?.text)), computerId: result._meta?.computerId, computerName: result._meta?.computerName };
    } catch (error) { return errorReply(reply, error); }
  });
}

export function registerComputerControl(control: FastifyInstance, manager: ComputerManager) {
  control.get('/computer/connect', { websocket: true }, (socket) => {
    let computerId: string | undefined;
    let disconnected = false;
    function disconnect() {
      if (disconnected) return;
      disconnected = true;
      // Only retire this peer. A reconnect may already own the same computer ID.
      manager.disconnected(peer);
      if (socket.readyState !== WebSocket.CLOSED) socket.terminate();
    }
    const peer = new ComputerPeer((message) => {
      // A handler can finish while the socket is closing, before its close event.
      if (socket.readyState !== WebSocket.OPEN) return disconnect();
      const data = JSON.stringify(message);
      if (Buffer.byteLength(data) > MAX_FRAME_BYTES) throw new Error('Результат больше допустимого размера');
      try {
        socket.send(data, (error) => { if (error) disconnect(); });
      } catch {
        disconnect();
      }
    }, async (method, params) => {
      if (method === 'register') {
        if (computerId && computerId !== params?.manifest?.id) throw new Error('Идентификатор компьютера изменился');
        const result = manager.register(params, peer);
        computerId = result.computerId;
        return result;
      }
      if (!computerId || !manager.owns(peer, computerId)) throw new Error('Компьютер не зарегистрирован');
      if (method === 'elicit') {
        if (!bindingTargets(manager.binding(params.bindingId)).some((target) => target.computerId === computerId)) throw new Error('Чат принадлежит другому компьютеру');
        return manager.elicit(params.bindingId, params.request, computerId);
      }
      if (method === 'ping') return {};
      throw new Error('Неизвестный запрос компьютера');
    });
    socket.on('message', (data) => {
      try { void peer.receive(JSON.parse(data.toString())).catch(disconnect); }
      catch { socket.close(1003, 'Invalid message'); }
    });
    socket.on('error', disconnect);
    socket.on('close', disconnect);
  });
  control.post('/computer/tools', async (req, reply) => {
    try { return { tools: manager.tools((req.body as any)?.bindingId) }; }
    catch (error) { return errorReply(reply, error); }
  });
  control.post('/computer/call', { bodyLimit: MAX_FRAME_BYTES }, async (req, reply) => {
    try {
      const { bindingId, name, arguments: args, operationId } = req.body as any;
      if (typeof name !== 'string' || !args || typeof args !== 'object' || Array.isArray(args) || typeof operationId !== 'string') return reply.code(400).send({ error: 'Некорректный вызов инструмента' });
      return await manager.call(bindingId, name, args, operationId);
    } catch (error) { return errorReply(reply, error); }
  });
}
