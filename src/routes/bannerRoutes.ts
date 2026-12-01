// src/routes/bannerRoutes.ts
import { Router } from 'express';
import multer from 'multer';
import { createBanner, getActiveBanners } from '../controllers/comms/bannerController';

const router = Router();

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 5 * 1024 * 1024,
  },
});

router.get('/', getActiveBanners);

router.post(
  '/',
  upload.fields([
    { name: 'desktopImage', maxCount: 1 },
    { name: 'mobileImage', maxCount: 1 },
  ]),
  createBanner
);

export default router;