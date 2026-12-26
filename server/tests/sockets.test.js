import { jest } from '@jest/globals';
import { rocSockets } from '../src/sockets.js';

test('players can only move themselves, and only to a sim channel', () => {
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  const handlers = {};
  const socket = { id: 'socket-a', on: (event, handler) => { handlers[event] = handler; } };
  const gameManager = {
    sims: [{ config: { channel: 'sim-channel' } }],
    findUserBySocketId: jest.fn(() => ({ discordId: 'a' })),
    movePlayerToVoiceChannel: jest.fn()
  };
  rocSockets(socket, gameManager);
  const move = handlers.movePlayerVoiceChannel;

  for (const msg of [undefined, null, {}, { user: 'a', channel: 'private-room' }]) move(msg);
  gameManager.findUserBySocketId.mockReturnValueOnce(null);
  move({ user: 'a', channel: 'sim-channel' });
  expect(gameManager.movePlayerToVoiceChannel).not.toHaveBeenCalled();

  move({ user: 'b', channel: 'sim-channel' });
  expect(gameManager.movePlayerToVoiceChannel).toHaveBeenCalledWith('a', 'sim-channel');
});
