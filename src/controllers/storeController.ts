// src/controllers/storeController.ts
import { Request, Response } from 'express';
import prisma from '../lib/prisma';
import { AuthRequest } from '../middlewares/authMiddleware';

const sanitizeStorePublic = <T extends Record<string, any>>(store: T) => {
    const { mpAccessToken, mpRefreshToken, ...safeStore } = store;
    return {
        ...safeStore,
        isMpConnected: Boolean(store.mpCollectorId && mpAccessToken),
    };
};

// 1. OBTENER TIENDAS PÚBLICAS
export const getStores = async (req: Request, res: Response) => {
    try {
        const stores = await prisma.store.findMany({
            include: { owner: { select: { name: true } } },
            orderBy: { createdAt: 'desc' }
        });
        res.json(stores.map(sanitizeStorePublic));
    } catch (error) {
        console.error('Error al obtener tiendas:', error);
        res.status(500).json({ error: 'Error interno al cargar tiendas.' });
    }
};

// 2. OBTENER MIS TIENDAS (PROTEGIDO)
export const getMyStores = async (req: AuthRequest, res: Response) => {
    try {
        const userId = req.userId;
        const stores = await prisma.store.findMany({
            where: { ownerId: userId },
            orderBy: { createdAt: 'desc' }
        });
        res.json(stores.map(sanitizeStorePublic));
    } catch (error) {
        console.error('Error al obtener mis tiendas:', error);
        res.status(500).json({ error: 'Error interno al cargar tus tiendas.' });
    }
};

// 3. OBTENER UNA TIENDA POR ID (PÚBLICO)
export const getStoreById = async (req: Request, res: Response) => {
    try {
        const { id } = req.params;
        const store = await prisma.store.findUnique({
            where: { id },
            include: {
                owner: {
                    select: {
                        id: true,
                        name: true,
                        professionalProfile: true
                    }
                },
                products: {
                    where: { 
                        status: 'DISPONIBLE',
                        stock: { gt: 0 }
                    },
                    orderBy: { createdAt: 'desc' },
                    include: { category: { select: { name: true } } }
                }
            }
        });

        if (!store) return res.status(404).json({ error: 'Tienda o perfil no encontrado.' });

        res.json(sanitizeStorePublic(store));
    } catch (error) {
        console.error('Error al obtener la tienda:', error);
        res.status(500).json({ error: 'Error interno al cargar la tienda.' });
    }
};

// 4. CREAR TIENDA CON MURO KYC (PROTEGIDO)
export const createStore = async (req: AuthRequest, res: Response) => {
    try {
        const userId = req.userId;
        const { name, description, logoUrl, type, cbu, cvu, alias, dni } = req.body;

        if (!name) return res.status(400).json({ error: 'El nombre de la tienda es obligatorio.' });
        
        // BRIEF #040: El CBU/CVU es obligatorio para el nuevo modelo comercial
        if (!cbu && !cvu) return res.status(400).json({ error: 'Debes proporcionar un CBU o CVU para recibir pagos.' });
        
        // --- MURO KYC COMERCIAL: Validación en tiempo real (Task 53.4) ---
        const user = await prisma.user.findUnique({ where: { id: userId! } });
        if (!user) return res.status(404).json({ error: 'Usuario no encontrado.' });

        // Si el usuario no tiene DNI registrado y no lo está enviando en el formulario
        if (!user.dni && !dni) {
            return res.status(403).json({ 
                error: 'KYC_REQUIRED', 
                message: 'Por normativas de prevención de fraude y Fideicomiso, necesitamos validar tu identidad antes de habilitar tus cobros.' 
            });
        }
        // ----------------------------------------------------

        // Validar que el tipo sea uno de los permitidos en la nueva arquitectura
        const validTypes = ['PRODUCT_STORE', 'SERVICE_PROFESSIONAL', 'DIGITAL_CREATOR'];
        const storeType = validTypes.includes(type) ? type : 'PRODUCT_STORE';

        // BRIEF #041: Requisito de Perfil Profesional
        if (storeType === 'SERVICE_PROFESSIONAL') {
            const profProfile = await prisma.professionalProfile.findUnique({
                where: { userId: userId! }
            });

            // Requerimos que al menos existan credenciales o formación cargadas
            if (!profProfile || (!profProfile.certifications.length && !profProfile.education)) {
                return res.status(403).json({ 
                    error: 'Requisito profesional incompleto. Debes configurar tu formación o matrícula en tu Perfil Profesional antes de abrir una tienda de servicios.' 
                });
            }
        }

        // --- TRANSACCIÓN ATÓMICA: Empalme KYC y Alta de Tienda ---
        const result = await prisma.$transaction(async (tx) => {
            // Si el usuario envió su DNI/CUIL ahora, lo guardamos para blanquear su identidad
            if (!user.dni && dni) {
                await tx.user.update({
                    where: { id: userId! },
                    data: { dni: dni }
                });
            }

            // Creamos la tienda acoplada al usuario y la marcamos como verificada (Task 53.4)
            const newStore = await tx.store.create({
                data: {
                    name, 
                    description, 
                    logoUrl, 
                    type: storeType, 
                    cbu: cbu || null,
                    cvu: cvu || null,
                    alias: alias || null,
                    ownerId: userId!,
                    isMerchantVerified: true // <-- Impactamos el blindaje comercial
                }
            });

            return newStore;
        });

        res.status(201).json(sanitizeStorePublic(result));
    } catch (error: any) {
        // Manejo de error si otro usuario ya registró el mismo DNI
        if (error.code === 'P2002' && error.meta?.target?.includes('dni')) {
            return res.status(409).json({ error: 'El CUIT/CUIL ingresado ya se encuentra vinculado a otro perfil comercial.' });
        }
        console.error('Error al crear tienda:', error);
        res.status(500).json({ error: 'Error interno al crear la tienda.' });
    }
};

// 5. ACTUALIZAR TIENDA (PROTEGIDO)
export const updateStore = async (req: AuthRequest, res: Response) => {
    try {
        const { id } = req.params;
        const userId = req.userId;
        const { name, description, logoUrl, type, cbu, cvu, alias } = req.body;

        const store = await prisma.store.findUnique({ where: { id } });
        if (!store) return res.status(404).json({ error: 'Tienda no encontrada.' });
        if (store.ownerId !== userId) return res.status(403).json({ error: 'No tienes permiso para editar esta tienda.' });

        // Validar tipo si se intenta cambiar
        let updateType = store.type;
        if (type) {
             const validTypes = ['PRODUCT_STORE', 'SERVICE_PROFESSIONAL', 'DIGITAL_CREATOR'];
             if(validTypes.includes(type)) updateType = type as any; // Casteo simple para TS
        }

        const updatedStore = await prisma.store.update({
            where: { id },
            data: { 
                name, 
                description, 
                logoUrl, 
                type: updateType, 
                cbu, 
                cvu, 
                alias 
            }
        });

        res.json(sanitizeStorePublic(updatedStore));
    } catch (error) {
        console.error('Error al actualizar tienda:', error);
        res.status(500).json({ error: 'Error interno al actualizar la tienda.' });
    }
};