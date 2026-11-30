// src/routes/userRoutes.ts
import { Router } from 'express';
import { 
    getDashboard, 
    getUserProfile, 
    updateUserProfile, 
    getPublicProfile,
    getBankingDetails,
    updateBankingDetails,
    getMyNeeds,
    getMyAddresses,
    createMyAddress,
    deleteMyAddress
} from '../controllers/userController';
import { authMiddleware } from '../middlewares/authMiddleware';

const router = Router();

// 1. DASHBOARD INTEGRAL
router.get('/user/dashboard', authMiddleware, getDashboard);

// 2. PERFIL PROFESIONAL (EDICIÓN)
router.get('/user/profile', authMiddleware, getUserProfile);
router.put('/user/profile', authMiddleware, updateUserProfile);

// 3. PERFIL PÚBLICO (VISTA CLIENTE)
router.get('/user/:userId/public-profile', getPublicProfile);

// 4. SISTEMA BANCARIO (CBU/CVU)
router.get('/user/banking', authMiddleware, getBankingDetails);
router.patch('/user/banking', authMiddleware, updateBankingDetails);

// 5. MIS PEDIDOS (MERCADO INVERSO)
router.get('/user/needs', authMiddleware, getMyNeeds);

// 6. DOMICILIOS GUARDADOS DEL COMPRADOR (CHECKOUT ESTILO MERCADO LIBRE)
router.get('/user/addresses', authMiddleware, getMyAddresses);
router.post('/user/addresses', authMiddleware, createMyAddress);
router.delete('/user/addresses/:id', authMiddleware, deleteMyAddress);

export default router;