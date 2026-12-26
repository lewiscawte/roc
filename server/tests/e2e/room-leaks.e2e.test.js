import { jest } from '@jest/globals';
import { EventEmitter } from 'node:events';
import UnifiedCallManager from '../../src/UnifiedCallManager.js';
import ROCManager from '../../src/ROCManager.js';
import DiscordBot from '../../src/bot.js';
import PhoneManager from '../../src/phonemanager.js';
import Simulation from '../../src/model/simulation.js';
import Player from '../../src/model/player.js';
import { createIoMock } from './helpers/ioMock.js';

const NAMES = ['a', 'b', 'c', 'd'];

// Fake Discord whose moves send voiceStateUpdate and track who is in each channel, as the real one does
function createVoiceClient(rooms) {
  const client = new EventEmitter();
  const channels = new Map(['lobby', ...rooms].map(id => [id, { id, name: id, members: new Map() }]));
  const members = new Map();
  const move = (id, channelId) => {
    const member = members.get(id);
    const from = member.voice.channel;
    const to = channelId ? channels.get(channelId) : null;
    from?.members.delete(id);
    to?.members.set(id, member);
    member.voice.channel = to;
    client.emit('voiceStateUpdate',
      { id, channel: from, channelId: from?.id ?? null },
      { id, channel: to, channelId: to?.id ?? null });
  };
  for (const id of NAMES) {
    const member = { id, voice: { channel: channels.get('lobby') } };
    member.voice.setChannel = async channelId => {
      if (!member.voice.channel) throw new Error('Target user is not connected to voice.');
      move(id, channelId);
      return member;
    };
    members.set(id, member);
    channels.get('lobby').members.set(id, member);
  }
  const guild = {
    members: { fetch: async id => members.get(id) },
    channels: { cache: channels, fetch: async id => channels.get(id) }
  };
  client.guilds = { fetch: async () => guild, cache: { get: () => guild } };
  return { client, move, where: id => members.get(id).voice.channel?.id ?? null };
}

describe('private call rooms are always given back', () => {
  let bot, roc, ucm, discord;

  beforeEach(() => {
    for (const level of ['log', 'info', 'warn', 'error']) jest.spyOn(console, level).mockImplementation(() => {});
    discord = createVoiceClient(['room-1', 'room-2']);
    bot = new DiscordBot('token', '!', 'guild', discord.client);
    bot.privateCallChannels = ['room-1', 'room-2'].map(id => ({ id, reserved: false, inUse: false }));
    bot.attachEventHandlers();

    const io = createIoMock();
    const phones = new PhoneManager({ loadSimulation: () => null, getSimulationMetadata: () => [] });
    roc = new ROCManager(io, bot, phones, null, null, null);
    phones.setGameManager(roc);
    ucm = new UnifiedCallManager(phones, bot, io, roc);
    roc.setCallManager(ucm);
    bot.setGameManager(roc);

    const sim = new Simulation('sim', {
      name: 'Sim',
      panels: NAMES.map(id => ({ id, name: id, neighbours: NAMES.filter(n => n !== id).map(panelId => ({ simId: 'sim', panelId })) }))
    }, []);
    sim.panels = phones.generatePhonesForSim(sim);
    roc.sims.push(sim);
    for (const id of NAMES) {
      const socket = { id: `socket-${id}`, disconnected: false, emit: jest.fn() };
      roc.users[id] = new Player(socket, id, 'lobby');
      phones.assignPhone(phones.getPhone(`sim_${id}`), roc.users[id]);
    }
  });

  afterEach(async () => {
    for (const id of [...ucm.activeCalls.keys(), ...ucm.requestedCalls.keys()]) await ucm.terminateCall(null, id);
    jest.restoreAllMocks();
  });

  const settle = () => new Promise(resolve => setTimeout(resolve, 20));
  const ring = (from, to) => ucm.placeCall({
    senderPhoneId: `sim_${from}`, receiver: `sim_${to}`, callType: 'p2p', callLevel: 'normal', options: { socketId: `socket-${from}` }
  });
  const closeBrowser = id => { roc.users[id].socket.disconnected = true; };
  const freeRooms = () => bot.privateCallChannels.filter(c => !c.reserved && !c.inUse).length;

  test.each([
    ['closing the browser', id => closeBrowser(id)],
    ['quitting', id => roc.deleteUser(roc.users[id])],
  ])('after %s mid-call and then leaving voice', async (_, stop) => {
    const call = await ring('a', 'b');
    expect(await ucm.acceptCall('socket-b', call)).toBe(true);
    expect(freeRooms()).toBe(1);

    ['a', 'b'].forEach(stop);
    ['a', 'b'].forEach(id => discord.move(id, null));
    await settle();

    expect(freeRooms()).toBe(2);
    expect(ucm.activeCalls.size).toBe(0);
  });

  test('after everyone in an emergency call drops out of voice', async () => {
    await ucm.placeCall({ senderPhoneId: 'sim_a', callType: 'REC', callLevel: 'emergency', options: { socketId: 'socket-a' } });
    for (let i = 0; i < 50 && discord.where('d') === 'lobby'; i++) await settle();
    expect(NAMES.map(discord.where)).toEqual(Array(4).fill('room-1'));

    for (const id of NAMES) {
      discord.move(id, null);
      await settle();
    }

    expect(freeRooms()).toBe(2);
    expect(ucm.activeCalls.size).toBe(0);
  });

  test('nobody is left behind when answering fails halfway', async () => {
    const call = await ring('b', 'a');
    discord.move('a', null);
    expect(await ucm.acceptCall('socket-a', call)).toBe(false);
    await settle();

    expect(discord.where('b')).toBe('lobby');
    expect(freeRooms()).toBe(2);
  });

  test('a room with someone in it is never given to another call', async () => {
    discord.move('d', 'room-1');
    bot.privateCallChannels[0].inUse = false;
    const call = await ring('a', 'b');
    await ucm.acceptCall('socket-b', call);

    expect(discord.where('a')).toBe('room-2');
  });

  test('a call ended normally is only reported as ended once', async () => {
    const ended = jest.spyOn(ucm, 'broadcastCallEnded');
    const call = await ring('a', 'b');
    await ucm.acceptCall('socket-b', call);
    await ucm.leaveCall('socket-b', call);
    await settle();

    expect(ended).toHaveBeenCalledTimes(1);
    expect(freeRooms()).toBe(2);
  });
});
