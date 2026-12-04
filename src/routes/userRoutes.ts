// src/routes/userRoutes.ts
import { Router } from 'express';
import {
  getMe,
  completeOnboardingProfile,
  updateMyAvatar,
  getUserProfile,
  updateUserProfile,
  getPublicProfile,
} from '../controllers/users/userProfileController';
import { getDashboard, getMyNeeds } from '../controllers/users/dashboardController';
import {
  getBankingDetails,
  updateBankingDetails,
  getMyBankAccounts,
  createBankAccount,
  deleteBankAccount,
} from '../controllers/users/bankAccountController';
import {
  getMyAddresses,
  createMyAddress,
  deleteMyAddress,
} from '../controllers/users/addressController';
import { authMiddleware } from '../middlewares/authMiddleware';

const router = Router();

// 0. PERFIL OPERATIVO, ONBOARDING POST-GOOGLE Y AVATAR (BRIEF #061B)
router.get('/user/me', authMiddleware, getMe);
router.put('/user/onboarding-profile', authMiddleware, completeOnboardingProfile);
router.patch('/user/avatar', authMiddleware, updateMyAvatar);

// 1. DASHBOARD INTEGRAL
router.get('/user/dashboard', authMiddleware, getDashboard);

// 2. PERFIL PROFESIONAL (EDICIÓN)
router.get('/user/profile', authMiddleware, getUserProfile);
router.put('/user/profile', authMiddleware, updateUserProfile);

// 3. PERFIL PÚBLICO (VISTA CLIENTE)
router.get('/user/:userId/public-profile', getPublicProfile);

// 4. SISTEMA BANCARIO LEGACY + BILLETERA DE CUENTAS GUARDADAS (BRIEF #061B)
router.get('/user/banking', authMiddleware, getBankingDetails);
router.patch('/user/banking', authMiddleware, updateBankingDetails);
router.get('/user/bank-accounts', authMiddleware, getMyBankAccounts);
router.post('/user/bank-accounts', authMiddleware, createBankAccount);
router.delete('/user/bank-accounts/:id', authMiddleware, deleteBankAccount);

// 5. MIS PEDIDOS (MERCADO INVERSO)
router.get('/user/needs', authMiddleware, getMyNeeds);

// 6. DOMICILIOS GUARDADOS DEL COMPRADOR (CHECKOUT ESTILO MERCADO LIBRE)
router.get('/user/addresses', authMiddleware, getMyAddresses);
router.post('/user/addresses', authMiddleware, createMyAddress);
router.delete('/user/addresses/:id', authMiddleware, deleteMyAddress);

export default router;