export type IUser = {
  name: string;
  userId: string;
  socketId: string;
  isAvailable: boolean;
  lastMatchedAt?: number;
  blocked?: boolean; // example flag
};

export type Room = {
  id: string;
  a: string;
  b: string;
  createdAt: number;
};
