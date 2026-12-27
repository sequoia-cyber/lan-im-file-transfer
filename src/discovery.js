import dgram from 'node:dgram';
import { EventEmitter } from 'node:events';
import { localInterfaces } from './network.js';

export class Discovery extends EventEmitter {
  constructor({ config, identity, logger = console }) {
    super();
    this.config = config;
    this.identity = identity;
    this.logger = logger;
    this.socket = null;
    this.timer = null;
    this.started = false;
  }

  announcePayload() {
    return Buffer.from(JSON.stringify({
      type: 'announce',
      v: 1,
      device: {
        id: this.identity.id,
        name: this.identity.name,
        port: this.config.tlsPort,
        addresses: localInterfaces().map((item) => item.address),
        version: '0.1.0',
      },
      sentAt: new Date().toISOString(),
    }));
  }

  start() {
    if (this.started) return;
    this.started = true;
    const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    this.socket = socket;

    socket.on('error', (error) => {
      this.logger.warn(`UDP 发现套接字错误: ${error.message}`);
    });

    socket.on('message', (buffer, rinfo) => {
      let message;
      try {
        message = JSON.parse(buffer.toString('utf8'));
      } catch {
        return;
      }
      if (!message || message.v !== 1 || !message.device) return;
      if (message.device.id === this.identity.id) return;

      this.emit('device', {
        device: message.device,
        sourceAddress: rinfo.address,
        sourcePort: rinfo.port,
      });

      if (message.type === 'query') {
        this.sendUnicast(rinfo.address, rinfo.port);
      }
    });

    socket.bind(this.config.udpPort, () => {
      socket.setBroadcast(true);
      for (const item of localInterfaces()) {
        try {
          socket.addMembership(this.config.multicast, item.address);
          socket.setMulticastInterface(item.address);
        } catch (error) {
          this.logger.warn(`加入多播组失败 ${item.address}: ${error.message}`);
        }
      }
      this.sendAnnounce();
      this.timer = setInterval(() => this.sendAnnounce(), 5000);
    });
  }

  sendAnnounce() {
    if (!this.socket) return;
    const payload = this.announcePayload();
    for (const item of localInterfaces()) {
      try {
        this.socket.setMulticastInterface(item.address);
      } catch (error) {
        this.logger.warn(`设置多播网卡失败 ${item.address}: ${error.message}`);
      }
      this.socket.send(payload, this.config.udpPort, this.config.multicast, (error) => {
        if (error) this.logger.warn(`多播发送失败: ${error.message}`);
      });
      this.socket.send(payload, this.config.udpPort, item.broadcast, (error) => {
        if (error) this.logger.warn(`广播发送失败: ${error.message}`);
      });
    }
  }

  sendUnicast(address, port) {
    if (!this.socket) return;
    this.socket.send(this.announcePayload(), port, address, (error) => {
      if (error) this.logger.warn(`单播发现响应失败: ${error.message}`);
    });
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (this.socket) {
      try { this.socket.close(); } catch { /* 已关闭 */ }
      this.socket = null;
    }
    this.started = false;
  }
}
