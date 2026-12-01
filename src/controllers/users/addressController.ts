// src/controllers/users/addressController.ts
import { Response } from 'express';
import prisma from '../../lib/prisma';
import { AuthRequest } from '../../middlewares/authMiddleware';

export const getMyAddresses = async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.userId;
    if (!userId) return res.status(401).json({ error: 'No autorizado.' });

    const addresses = await prisma.address.findMany({
      where: { userId },
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        street: true,
        number: true,
        zipCode: true,
        city: true,
        province: true,
        reference: true,
        latitude: true,
        longitude: true,
        createdAt: true,
      },
    });

    res.json(addresses);
  } catch (error) {
    console.error('Error al obtener domicilios:', error);
    res.status(500).json({ error: 'Error interno al cargar tus domicilios.' });
  }
};

export const createMyAddress = async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.userId;
    if (!userId) return res.status(401).json({ error: 'No autorizado.' });

    const { street, number, zipCode, city, province, reference, latitude, longitude } = req.body;

    if (!street || !String(street).trim()) {
      return res.status(400).json({ error: 'La calle o barrio es obligatorio.' });
    }

    const lat = Number(latitude);
    const lng = Number(longitude);

    if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat === 0 || lng === 0) {
      return res.status(400).json({
        error: 'Se requieren coordenadas GPS válidas para cotizar el envío con Neo Mandados.',
      });
    }

    const address = await prisma.address.create({
      data: {
        userId,
        street: String(street).trim(),
        number: number ? String(number).trim() : null,
        zipCode: zipCode ? String(zipCode).trim() : null,
        city: city && String(city).trim() ? String(city).trim() : 'Posadas',
        province: province && String(province).trim() ? String(province).trim() : 'Misiones',
        reference: reference ? String(reference).trim() : null,
        latitude: lat,
        longitude: lng,
      },
      select: {
        id: true,
        street: true,
        number: true,
        zipCode: true,
        city: true,
        province: true,
        reference: true,
        latitude: true,
        longitude: true,
        createdAt: true,
      },
    });

    res.status(201).json(address);
  } catch (error) {
    console.error('Error al guardar domicilio:', error);
    res.status(500).json({ error: 'Error interno al guardar el domicilio.' });
  }
};

export const deleteMyAddress = async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.userId;
    const { id } = req.params;

    const address = await prisma.address.findFirst({ where: { id, userId } });
    if (!address) return res.status(404).json({ error: 'Domicilio no encontrado.' });

    await prisma.address.delete({ where: { id } });
    res.json({ message: 'Domicilio eliminado.' });
  } catch (error) {
    console.error('Error al eliminar domicilio:', error);
    res
      .status(400)
      .json({ error: 'No se puede eliminar un domicilio asociado a envíos existentes.' });
  }
};