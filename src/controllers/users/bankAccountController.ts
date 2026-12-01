// src/controllers/users/bankAccountController.ts
import { Response } from 'express';
import prisma from '../../lib/prisma';
import { AuthRequest } from '../../middlewares/authMiddleware';

const EXACT_22_DIGITS = /^\d{22}$/;
const ALIAS_REGEX = /^[a-zA-Z0-9.-]{6,20}$/;

export const getBankingDetails = async (req: AuthRequest, res: Response) => {
  try {
    const store = await prisma.store.findFirst({
      where: { ownerId: req.userId },
      select: { cbu: true, cvu: true, alias: true },
    });
    res.json(store || { cbu: null, cvu: null, alias: null });
  } catch (error) {
    console.error('Error fetching banking details:', error);
    res.status(500).json({ error: 'Error al cargar datos bancarios.' });
  }
};

export const updateBankingDetails = async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.userId;
    let { cbu, cvu, alias } = req.body;

    if (!userId) return res.status(401).json({ error: 'No autorizado' });

    if (cbu) cbu = String(cbu).replace(/\D/g, '');
    if (cvu) cvu = String(cvu).replace(/\D/g, '');

    if (cbu && !EXACT_22_DIGITS.test(cbu)) {
      return res.status(400).json({ error: 'El CBU debe tener exactamente 22 dígitos numéricos.' });
    }
    if (cvu && !EXACT_22_DIGITS.test(cvu)) {
      return res.status(400).json({ error: 'El CVU debe tener exactamente 22 dígitos numéricos.' });
    }

    let store = await prisma.store.findFirst({ where: { ownerId: userId } });

    if (!store) {
      store = await prisma.store.create({
        data: {
          name: 'Mi Tienda',
          ownerId: userId,
          type: 'PRODUCT_STORE',
          cbu: cbu || null,
          cvu: cvu || null,
          alias: alias || null,
        },
      });
    } else {
      store = await prisma.store.update({
        where: { id: store.id },
        data: {
          cbu: cbu || null,
          cvu: cvu || null,
          alias: alias || null,
        },
      });
    }

    res.json({
      message: 'Datos bancarios validados y actualizados correctamente',
      banking: { cbu: store.cbu, cvu: store.cvu, alias: store.alias },
    });
  } catch (error) {
    console.error('Error actualizando datos bancarios:', error);
    res.status(500).json({ error: 'Error interno del servidor al actualizar datos bancarios.' });
  }
};

export const getMyBankAccounts = async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.userId;
    if (!userId) return res.status(401).json({ error: 'No autorizado.' });

    const accounts = await prisma.bankAccount.findMany({
      where: { userId },
      orderBy: [{ isDefault: 'desc' }, { createdAt: 'desc' }],
    });

    return res.json(accounts);
  } catch (error) {
    console.error('Error al obtener cuentas bancarias:', error);
    return res.status(500).json({ error: 'Error interno al cargar tus cuentas de cobro.' });
  }
};

export const createBankAccount = async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.userId;
    if (!userId) return res.status(401).json({ error: 'No autorizado.' });

    const { label, bankOrWallet, cbuOrCvu, alias, holderName, cuitOrDni, isDefault } = req.body;

    if (!label || !String(label).trim()) {
      return res
        .status(400)
        .json({ error: 'Ingresá un nombre identificador para la cuenta (ej. Mercado Pago Principal).' });
    }

    if (!holderName || !String(holderName).trim()) {
      return res.status(400).json({ error: 'El nombre del titular de la cuenta es obligatorio.' });
    }

    const cleanCbuOrCvu = cbuOrCvu ? String(cbuOrCvu).replace(/\D/g, '') : '';
    const cleanAlias = alias ? String(alias).trim() : '';

    if (!cleanCbuOrCvu && !cleanAlias) {
      return res
        .status(400)
        .json({ error: 'Debés ingresar un CBU/CVU de 22 dígitos o un Alias válido.' });
    }

    if (cleanCbuOrCvu && !EXACT_22_DIGITS.test(cleanCbuOrCvu)) {
      return res
        .status(400)
        .json({ error: 'El CBU/CVU debe contener exactamente 22 dígitos numéricos.' });
    }

    if (cleanAlias && !ALIAS_REGEX.test(cleanAlias)) {
      return res.status(400).json({
        error: 'El Alias debe tener entre 6 y 20 caracteres alfanuméricos, puntos o guiones.',
      });
    }

    const cleanCuitOrDni = cuitOrDni ? String(cuitOrDni).replace(/\D/g, '') : null;

    const existingCount = await prisma.bankAccount.count({ where: { userId } });
    const shouldBeDefault = Boolean(isDefault) || existingCount === 0;

    const created = await prisma.$transaction(async (tx) => {
      if (shouldBeDefault) {
        await tx.bankAccount.updateMany({
          where: { userId, isDefault: true },
          data: { isDefault: false },
        });
      }

      return tx.bankAccount.create({
        data: {
          userId,
          label: String(label).trim(),
          bankOrWallet: bankOrWallet ? String(bankOrWallet).trim() : null,
          cbuOrCvu: cleanCbuOrCvu || null,
          alias: cleanAlias || null,
          holderName: String(holderName).trim(),
          cuitOrDni: cleanCuitOrDni || null,
          isDefault: shouldBeDefault,
        },
      });
    });

    return res.status(201).json(created);
  } catch (error) {
    console.error('Error al crear cuenta bancaria:', error);
    return res.status(500).json({ error: 'Error interno al guardar la cuenta de cobro.' });
  }
};

export const deleteBankAccount = async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.userId;
    const { id } = req.params;
    if (!userId) return res.status(401).json({ error: 'No autorizado.' });

    const existing = await prisma.bankAccount.findFirst({
      where: { id, userId },
    });

    if (!existing) {
      return res.status(404).json({ error: 'Cuenta bancaria no encontrada.' });
    }

    await prisma.$transaction(async (tx) => {
      await tx.bankAccount.delete({ where: { id: existing.id } });

      if (existing.isDefault) {
        const nextAccount = await tx.bankAccount.findFirst({
          where: { userId },
          orderBy: { createdAt: 'desc' },
        });
        if (nextAccount) {
          await tx.bankAccount.update({
            where: { id: nextAccount.id },
            data: { isDefault: true },
          });
        }
      }
    });

    return res.json({ message: 'Cuenta de cobro eliminada correctamente.' });
  } catch (error) {
    console.error('Error al eliminar cuenta bancaria:', error);
    return res.status(500).json({ error: 'Error interno al eliminar la cuenta de cobro.' });
  }
};