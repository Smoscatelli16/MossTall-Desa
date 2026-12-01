// src/routes/chatRoutes.ts
import { Router } from 'express';
import {
  getInbox,
  getOrCreateChatRoom,
  getMessages,
  sendMessage,
  generatePaymentOffer,
} from '../controllers/comms/chatController';
import { authMiddleware } from '../middlewares/authMiddleware';

const router = Router();

router.get('/inbox', authMiddleware, getInbox);
router.get('/:transactionId', authMiddleware, getOrCreateChatRoom);
router.get('/room/:chatRoomId/messages', authMiddleware, getMessages);
router.post('/message', authMiddleware, sendMessage);
router.post('/offer', authMiddleware, generatePaymentOffer);

export default router;