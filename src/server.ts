import express from "express";
import { createServer } from "node:http";
import { Server } from "socket.io";
import { join } from "node:path";
import { IUser, Room } from "./@types/type";
import { findAvailableUser } from "./utils/helper";
import * as crypto from "node:crypto";
const app = express();
const httpServer = createServer(app);
app.use(express.json());

// Settings
const MIN_REMATCH_COOLDOWN_MS = 2000; // simple cooldown to avoid instant requeue spam

function now() {
  return Date.now();
}

const io = new Server(httpServer, {
  cors: {
    origin: "*",
  },
});

// let connectedUsers: IUser[] = [];

const users = new Map<string, IUser>(); // socketId -> User
const waitingQueue: string[] = []; // socketIds
const rooms = new Map<string, Room>();

function pushToQueueIfAvailable(socketId: string) {
  const u = users.get(socketId);
  if (!u || u.blocked) return;
  if (!u.isAvailable) return;
  // avoid duplicates in queue
  if (!waitingQueue.includes(socketId)) waitingQueue.push(socketId);
  attemptMatch();
}

function removeFromQueue(socketId: string) {
  const idx = waitingQueue.indexOf(socketId);
  if (idx !== -1) waitingQueue.splice(idx, 1);
}

function attemptMatch() {
  // While at least 2 available users exist, pair them (random)
  console.log(waitingQueue);
  while (waitingQueue.length >= 2) {
    // pick random index for first user
    const i = Math.floor(Math.random() * waitingQueue.length);
    const aId = waitingQueue.splice(i, 1)[0];

    // pick another random index from remaining queue
    const j = Math.floor(Math.random() * waitingQueue.length);
    const bId = waitingQueue.splice(j, 1)[0];

    const a = users.get(aId);
    const b = users.get(bId);

    // validate
    if (!a || !b || a.blocked || b.blocked) {
      if (a && !a.blocked) pushToQueueIfAvailable(aId);
      if (b && !b.blocked) pushToQueueIfAvailable(bId);
      continue;
    }

    // create room
    const roomId = generateRoomId();
    const room: Room = { id: roomId, a: aId, b: bId, createdAt: now() };
    rooms.set(roomId, room);

    // mark unavailable
    a.isAvailable = false;
    b.isAvailable = false;
    a.lastMatchedAt = now();
    b.lastMatchedAt = now();

    // make sockets join the room
    const sockA = io.sockets.sockets.get(aId);
    const sockB = io.sockets.sockets.get(bId);
    sockA?.join(roomId);
    sockB?.join(roomId);

    // notify both users
    const payloadForA = {
      roomId,
      partner: { name: b.name, userId: b.userId, socketId: b.socketId },
    };
    const payloadForB = {
      roomId,
      partner: { name: a.name, userId: a.userId, socketId: a.socketId },
    };
    console.log("payloadForA", payloadForA);
    console.log("payloadForB", payloadForB);
    sockA?.emit("matched", payloadForA);
    sockB?.emit("matched", payloadForB);
  }
}

function generateRoomId() {
  return crypto.randomBytes(6).toString("hex");
}

io.on("connection", (socket) => {
  console.log(`Client connected: ${socket.id}`);
  // socket.on("join", (data) => {
  //   console.log(data);
  // });
  socket.on("join", ({ name, userId }: { name: string; userId: string }) => {
    if (!name || !userId) {
      socket.emit("error", "name and userId required");
      return;
    }
    console.log(name);
    console.log(userId);
    // connectedUsers.push({
    //   userId: userId,
    //   socketId: socket.id,
    //   name: name,
    //   isAvailable: true,
    // });

    const user: IUser = {
      socketId: socket.id,
      name,
      userId,
      isAvailable: true,
    };
    users.set(socket.id, user);
    pushToQueueIfAvailable(socket.id);
    console.log(user);
    socket.emit("joined", { socketId: socket.id });

    // const partner = findAvailableUser(connectedUsers, socket.id);

    // if (partner !== undefined) {
    //   console.log(partner.userId === userId);
    //   if (partner.userId !== userId) {
    //     const roomId = `room-${partner.socketId}-${socket.id}`;
    //     console.log("RoomId", roomId);
    //     socket.join(roomId);
    //     // Telling socket get my partner socketid and make it join same room
    //     io.sockets.sockets.get(partner?.socketId!)?.join(socket.id);

    //     // After Join Make both of them unavailable
    //     connectedUsers = connectedUsers.map((user) =>
    //       user.socketId === socket.id || user.socketId === partner?.socketId
    //         ? { ...user, isAvailable: false }
    //         : user
    //     );

    //     // Send Room Info
    //     io.to(roomId).emit("roomCreated", {
    //       roomId,
    //       users: [
    //         { name, userId, socketId: socket.id },
    //         {
    //           name: partner.name,
    //           userId: partner.userId,
    //           socketId: partner.socketId,
    //         },
    //       ],
    //     });
    //   }
    // }
  });

  socket.on("leave", (roomId: string) => {
    const room = rooms.get(roomId);
    if (!room) return;
    // tell other
    const otherSocketId = room.a === socket.id ? room.b : room.a;
    const otherSock = io.sockets.sockets.get(otherSocketId);

    // remove room
    rooms.delete(roomId);
    // remove sockets from room
    socket.leave(roomId);
    otherSock?.leave(roomId);

    // mark this socket available? we will allow leaving user to decide - here mark available
    const me = users.get(socket.id);
    if (me) {
      me.isAvailable = true;
      me.lastMatchedAt = now();
      pushToQueueIfAvailable(socket.id);
    }

    if (otherSock) {
      const otherUser = users.get(otherSocketId);
      if (otherUser) {
        otherUser.isAvailable = true;
        otherUser.lastMatchedAt = now();
        // notify other that partner left, and requeue for rematch
        otherSock.emit("partnerLeft");
        pushToQueueIfAvailable(otherSocketId);
      }
    }

    // socket.leave(roomId);

    // // Make Both user available again
    // connectedUsers = connectedUsers.map((user) =>
    //   user.socketId === socket.id ? { ...user, isAvailable: false } : user
    // );
    // // Find other user in the room and mark them available
    // const roomSockets = io.sockets.adapter.rooms.get(roomId);
    // if (roomSockets) {
    //   roomSockets.forEach((id) => {
    //     connectedUsers = connectedUsers.map((u) =>
    //       u.socketId === id ? { ...u, isAvailable: true } : u
    //     );
    //   });
    // }

    // io.to(roomId).emit("roomClosed");
  });

  // Forwarding signaling messages (WebRTC or text signaling) between peers in the room
  // payload: { roomId, type, data }
  socket.on(
    "signal",
    (payload: { roomId: string; type: string; data: any }) => {
      const { roomId, type, data } = payload || {};
      const room = rooms.get(roomId);
      if (!room) return;
      // forward to the other participant
      const otherSocketId = room.a === socket.id ? room.b : room.a;
      io.to(otherSocketId).emit("signal", { from: socket.id, type, data });
    }
  );

  // block/report partner (example)
  socket.on("report", (payload: { roomId: string; reason?: string }) => {
    const { roomId, reason } = payload || {};
    const room = rooms.get(roomId);
    if (!room) return;
    const otherSocketId = room.a === socket.id ? room.b : room.a;
    // mark other as blocked (naive example)
    const other = users.get(otherSocketId);
    if (other) other.blocked = true;
    // notify reporter ack and drop room
    socket.emit("reportAck", { success: true });
    io.to(otherSocketId).emit("blockedByReport");
    // cleanup room
    rooms.delete(roomId);
    removeFromQueue(otherSocketId);
    removeFromQueue(socket.id);
    // mark reporter available again
    const me = users.get(socket.id);
    if (me) {
      me.isAvailable = true;
      pushToQueueIfAvailable(socket.id);
    }
  });

  socket.on("message", (msg) => {
    console.log(`Message received: ${msg}`);
    io.emit("message", msg); // broadcast to all clients
  });

  socket.on("disconnect", () => {
    console.log("disconnect:", socket.id);
    // remove from waiting queue
    removeFromQueue(socket.id);

    // if user was in a room, notify partner and requeue them
    for (const [roomId, room] of rooms) {
      if (room.a === socket.id || room.b === socket.id) {
        const otherSocketId = room.a === socket.id ? room.b : room.a;
        const otherSock = io.sockets.sockets.get(otherSocketId);
        // remove room
        rooms.delete(roomId);
        // notify other
        if (otherSock) {
          const otherUser = users.get(otherSocketId);
          if (otherUser) {
            otherUser.isAvailable = true;
            otherUser.lastMatchedAt = now();
            otherSock.emit("partnerLeft");
            pushToQueueIfAvailable(otherSocketId);
          }
        }
      }
    }

    users.delete(socket.id);
    // console.log(`Client disconnected: ${socket.id}`);
    // connectedUsers = connectedUsers.filter((u) => u.socketId !== socket.id);
  });

  // request immediate rematch (user presses "next")
  socket.on("next", () => {
    // If user was in a room, remove that room and notify partner
    for (const [roomId, room] of rooms) {
      if (room.a === socket.id || room.b === socket.id) {
        const otherSocketId = room.a === socket.id ? room.b : room.a;
        const otherSock = io.sockets.sockets.get(otherSocketId);
        rooms.delete(roomId);
        socket.leave(roomId);
        otherSock?.leave(roomId);
        // make other's status available
        if (otherSock) {
          const otherUser = users.get(otherSocketId);
          if (otherUser) {
            otherUser.isAvailable = true;
            otherUser.lastMatchedAt = now();
            otherSock.emit("partnerLeft");
            pushToQueueIfAvailable(otherSocketId);
          }
        }
        break;
      }
    }

    const me = users.get(socket.id);
    if (me) {
      me.isAvailable = true;
      me.lastMatchedAt = now();
      pushToQueueIfAvailable(socket.id);
    }
  });
});

app.get("/", (_req, res) => {
  res.sendFile(join(__dirname, "/view/index.html"));
});

httpServer.listen(3000, () => {
  console.log("Server listening on http://localhost:3000");
});
