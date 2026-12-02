// src/services/categorySeedService.ts
import { ListingType, PrismaClient } from '@prisma/client';

type CategoryNode = {
  name: string;
  slug: string;
  children?: CategoryNode[];
};

type CategoryBranch = {
  storeType: ListingType;
  roots: CategoryNode[];
};

const MASTER_TAXONOMY: CategoryBranch[] = [
  {
    storeType: 'PRODUCTO',
    roots: [
      {
        name: 'Tecnología',
        slug: 'tecnologia',
        children: [
          {
            name: 'Celulares y Smartphones',
            slug: 'tecnologia-celulares-smartphones',
            children: [
              { name: 'Equipos Liberados', slug: 'tecnologia-celulares-equipos' },
              { name: 'Fundas y Protectores', slug: 'tecnologia-celulares-fundas-protectores' },
              { name: 'Cargadores y Cables', slug: 'tecnologia-celulares-cargadores-cables' },
              { name: 'Repuestos y Baterías', slug: 'tecnologia-celulares-repuestos' },
            ],
          },
          {
            name: 'Computación',
            slug: 'tecnologia-computacion',
            children: [
              { name: 'Notebooks y Laptops', slug: 'tecnologia-computacion-notebooks' },
              { name: 'PC de Escritorio y Componentes', slug: 'tecnologia-computacion-pc-componentes' },
              { name: 'Monitores y Periféricos', slug: 'tecnologia-computacion-monitores-perifericos' },
              { name: 'Almacenamiento y Redes', slug: 'tecnologia-computacion-almacenamiento-redes' },
            ],
          },
          {
            name: 'Audio y Video',
            slug: 'tecnologia-audio-video',
            children: [
              { name: 'Auriculares Inalámbricos y Cableados', slug: 'tecnologia-audio-auriculares' },
              { name: 'Parlantes Bluetooth y Equipos', slug: 'tecnologia-audio-parlantes' },
              { name: 'Televisores y Smart TV', slug: 'tecnologia-video-televisores' },
            ],
          },
          {
            name: 'Consolas y Gaming',
            slug: 'tecnologia-consolas-gaming',
            children: [
              { name: 'Consolas', slug: 'tecnologia-gaming-consolas' },
              { name: 'Videojuegos y Accesorios', slug: 'tecnologia-gaming-accesorios' },
            ],
          },
        ],
      },
      {
        name: 'Vehículos',
        slug: 'vehiculos',
        children: [
          {
            name: 'Autos y Camionetas',
            slug: 'vehiculos-autos-camionetas',
            children: [
              { name: 'Sedán y Hatchback', slug: 'vehiculos-autos-sedan-hatchback' },
              { name: 'Pick-up y Utilitarios', slug: 'vehiculos-autos-pickup-utilitarios' },
              { name: 'SUV y Familiares', slug: 'vehiculos-autos-suv' },
            ],
          },
          {
            name: 'Motos y Cuatriciclos',
            slug: 'vehiculos-motos',
            children: [
              { name: 'Motos Urbanas y Scooter', slug: 'vehiculos-motos-urbanas' },
              { name: 'Enduro y Cross', slug: 'vehiculos-motos-enduro' },
              { name: 'Cascos e Indumentaria Moto', slug: 'vehiculos-motos-cascos-indumentaria' },
            ],
          },
          {
            name: 'Repuestos y Accesorios',
            slug: 'vehiculos-repuestos-accesorios',
            children: [
              { name: 'Neumáticos y Llantas', slug: 'vehiculos-repuestos-neumaticos' },
              { name: 'Baterías y Encendido', slug: 'vehiculos-repuestos-baterias' },
              { name: 'Audio y Accesorios Vehiculares', slug: 'vehiculos-repuestos-accesorios-auto' },
            ],
          },
        ],
      },
      {
        name: 'Hogar, Muebles y Jardín',
        slug: 'hogar-muebles-jardin',
        children: [
          {
            name: 'Muebles de Interior',
            slug: 'hogar-muebles-interior',
            children: [
              { name: 'Sillones, Sofás y Living', slug: 'hogar-muebles-living' },
              { name: 'Camas, Colchones y Placares', slug: 'hogar-muebles-dormitorio' },
              { name: 'Mesas, Sillas y Escritorios', slug: 'hogar-muebles-mesas-sillas' },
            ],
          },
          {
            name: 'Jardín, Patio y Piscinas',
            slug: 'hogar-jardin-piscinas',
            children: [
              { name: 'Parrillas y Quincho', slug: 'hogar-jardin-parrillas' },
              { name: 'Plantas, Macetas y Paisajismo', slug: 'hogar-jardin-plantas' },
              { name: 'Piscinas y Mantenimiento', slug: 'hogar-jardin-piscinas-insumos' },
            ],
          },
          {
            name: 'Bazar y Decoración',
            slug: 'hogar-bazar-decoracion',
            children: [
              { name: 'Cocina y Vajilla', slug: 'hogar-bazar-cocina' },
              { name: 'Iluminación y Decoración', slug: 'hogar-bazar-iluminacion' },
            ],
          },
        ],
      },
      {
        name: 'Herramientas y Construcción',
        slug: 'herramientas-construccion',
        children: [
          {
            name: 'Herramientas Eléctricas',
            slug: 'herramientas-electricas',
            children: [
              { name: 'Taladros y Atornilladores', slug: 'herramientas-electricas-taladros' },
              { name: 'Amoladoras y Sierras', slug: 'herramientas-electricas-amoladoras-sierras' },
              { name: 'Soldadoras y Compresores', slug: 'herramientas-electricas-soldadoras' },
            ],
          },
          {
            name: 'Herramientas Manuales',
            slug: 'herramientas-manuales',
            children: [
              { name: 'Sets de Llaves y Tubos', slug: 'herramientas-manuales-llaves' },
              { name: 'Medición y Nivelación', slug: 'herramientas-manuales-medicion' },
            ],
          },
          {
            name: 'Materiales y Aberturas',
            slug: 'herramientas-materiales-aberturas',
            children: [
              { name: 'Aberturas de Aluminio y Madera', slug: 'herramientas-materiales-aberturas-item' },
              { name: 'Pinturería e Impermeabilizantes', slug: 'herramientas-materiales-pintureria' },
              { name: 'Electricidad e Iluminación Obra', slug: 'herramientas-materiales-electricidad' },
            ],
          },
        ],
      },
      {
        name: 'Electrodomésticos',
        slug: 'electrodomesticos',
        children: [
          {
            name: 'Climatización',
            slug: 'electro-climatizacion',
            children: [
              { name: 'Aires Acondicionados Split', slug: 'electro-climatizacion-aires' },
              { name: 'Ventiladores y Estufas', slug: 'electro-climatizacion-ventiladores' },
            ],
          },
          {
            name: 'Heladeras y Lavado',
            slug: 'electro-heladeras-lavado',
            children: [
              { name: 'Heladeras y Freezers', slug: 'electro-heladeras-freezers' },
              { name: 'Lavarropas y Secarropas', slug: 'electro-lavarropas' },
            ],
          },
          {
            name: 'Pequeños Electrodomésticos',
            slug: 'electro-pequenos',
            children: [
              { name: 'Cocina y Cafeteras', slug: 'electro-pequenos-cocina' },
              { name: 'Aspiradoras y Limpieza', slug: 'electro-pequenos-limpieza' },
            ],
          },
        ],
      },
      {
        name: 'Indumentaria y Calzado',
        slug: 'indumentaria-calzado',
        children: [
          {
            name: 'Ropa',
            slug: 'indumentaria-ropa',
            children: [
              { name: 'Remeras, Camisas y Chombas', slug: 'indumentaria-ropa-remeras' },
              { name: 'Pantalones, Jeans y Shorts', slug: 'indumentaria-ropa-pantalones' },
              { name: 'Abrigos y Camperas', slug: 'indumentaria-ropa-abrigos' },
            ],
          },
          {
            name: 'Calzado',
            slug: 'indumentaria-calzado-sub',
            children: [
              { name: 'Zapatillas Urbanas y Deportivas', slug: 'indumentaria-calzado-zapatillas' },
              { name: 'Zapatos, Botas y Sandalias', slug: 'indumentaria-calzado-zapatos' },
            ],
          },
          {
            name: 'Accesorios y Relojería',
            slug: 'indumentaria-accesorios',
            children: [
              { name: 'Mochilas, Carteras y Billeteras', slug: 'indumentaria-accesorios-mochilas' },
              { name: 'Lentes y Relojes', slug: 'indumentaria-accesorios-relojes' },
            ],
          },
        ],
      },
      {
        name: 'Deportes y Fitness',
        slug: 'deportes-fitness',
        children: [
          {
            name: 'Gimnasio y Musculación',
            slug: 'deportes-gimnasio-musculacion',
            children: [
              { name: 'Mancuernas, Barras y Discos', slug: 'deportes-gimnasio-pesas' },
              { name: 'Suplementos y Accesorios Gym', slug: 'deportes-gimnasio-suplementos' },
            ],
          },
          {
            name: 'Ciclismo y Aire Libre',
            slug: 'deportes-ciclismo-aire-libre',
            children: [
              { name: 'Bicicletas MTB y Ruta', slug: 'deportes-ciclismo-bicicletas' },
              { name: 'Camping, Pesca y Náutica Misiones', slug: 'deportes-camping-pesca' },
            ],
          },
          {
            name: 'Fútbol, Pádel y Tenis',
            slug: 'deportes-futbol-padel',
            children: [
              { name: 'Paletas de Pádel y Raquetas', slug: 'deportes-padel-paletas' },
              { name: 'Botines y Pelotas', slug: 'deportes-futbol-botines' },
            ],
          },
        ],
      },
      {
        name: 'Alimentos, Regionales y Mascotas',
        slug: 'alimentos-regionales-mascotas',
        children: [
          {
            name: 'Productos Regionales de Misiones',
            slug: 'regionales-misiones',
            children: [
              { name: 'Yerba Mate, Té y Mates', slug: 'regionales-misiones-yerba-mates' },
              { name: 'Miel, Dulces y Artesanías', slug: 'regionales-misiones-miel-dulces' },
            ],
          },
          {
            name: 'Mascotas',
            slug: 'mascotas',
            children: [
              { name: 'Alimentos y Snacks', slug: 'mascotas-alimentos' },
              { name: 'Accesorios, Camas y Juguetes', slug: 'mascotas-accesorios' },
            ],
          },
        ],
      },
      {
        name: 'Otros Productos',
        slug: 'otros-productos',
        children: [
          {
            name: 'Varios y Oportunidades',
            slug: 'otros-productos-varios',
            children: [
              { name: 'Otros Artículos (Especificar)', slug: 'otros-productos-especificar' },
            ],
          },
        ],
      },
    ],
  },
  {
    storeType: 'SERVICIO',
    roots: [
      {
        name: 'Servicios Profesionales y Oficios',
        slug: 'servicios-profesionales-oficios',
        children: [
          {
            name: 'Hogar, Construcción y Mantenimiento',
            slug: 'servicios-hogar-mantenimiento',
            children: [
              { name: 'Electricidad Matriculada', slug: 'servicios-hogar-electricidad' },
              { name: 'Plomería y Gas', slug: 'servicios-hogar-plomeria-gas' },
              { name: 'Aire Acondicionado y Refrigeración', slug: 'servicios-hogar-refrigeracion' },
              { name: 'Albañilería, Pintura y Durlock', slug: 'servicios-hogar-albanileria-pintura' },
              { name: 'Carpintería de Aluminio y Madera', slug: 'servicios-hogar-carpinteria' },
              { name: 'Jardinería y Poda', slug: 'servicios-hogar-jardineria' },
            ],
          },
          {
            name: 'Logística, Fletes y Transporte',
            slug: 'servicios-logistica-fletes',
            children: [
              { name: 'Fletes y Mudanzas Locales', slug: 'servicios-logistica-fletes-mudanzas' },
              { name: 'Cadetería y Encomiendas', slug: 'servicios-logistica-cadeteria' },
            ],
          },
          {
            name: 'Tecnología y Soporte Técnico',
            slug: 'servicios-tecnologia-soporte',
            children: [
              { name: 'Reparación de Celulares y PC', slug: 'servicios-tecnologia-reparacion' },
              { name: 'Desarrollo Web, Software e IA', slug: 'servicios-tecnologia-desarrollo-software' },
              { name: 'Cámaras de Seguridad y Redes', slug: 'servicios-tecnologia-seguridad-redes' },
            ],
          },
          {
            name: 'Profesionales, Salud y Bienestar',
            slug: 'servicios-profesionales-salud',
            children: [
              { name: 'Contadores, Abogados y Gestoría', slug: 'servicios-profesionales-legales-contables' },
              { name: 'Entrenamiento Personal y Estética', slug: 'servicios-bienestar-entrenamiento' },
              { name: 'Eventos, Fotografía y Catering', slug: 'servicios-eventos-fotografia' },
            ],
          },
          {
            name: 'Otros Servicios',
            slug: 'otros-servicios',
            children: [
              { name: 'Otros Servicios (Especificar)', slug: 'otros-servicios-especificar' },
            ],
          },
        ],
      },
    ],
  },
  {
    storeType: 'INFOPRODUCTO',
    roots: [
      {
        name: 'Infoproductos y Cursos',
        slug: 'infoproductos-cursos',
        children: [
          {
            name: 'Cursos y Capacitaciones',
            slug: 'infoproductos-capacitaciones',
            children: [
              { name: 'Programación, IA y Tecnología', slug: 'infoproductos-cursos-tecnologia' },
              { name: 'Marketing, Ventas y Negocios', slug: 'infoproductos-cursos-negocios' },
              { name: 'Idiomas y Apoyo Académico', slug: 'infoproductos-cursos-idiomas' },
            ],
          },
          {
            name: 'Guías, Ebooks y Plantillas',
            slug: 'infoproductos-guias-plantillas',
            children: [
              { name: 'Ebooks y Guías Descargables (PDF)', slug: 'infoproductos-ebooks-guias' },
              { name: 'Plantillas de Diseño, Excel y Notion', slug: 'infoproductos-plantillas' },
              { name: 'Planes de Entrenamiento y Nutrición', slug: 'infoproductos-planes-fitness' },
            ],
          },
          {
            name: 'Software, Assets y Recursos Digitales',
            slug: 'infoproductos-software-assets',
            children: [
              { name: 'Scripts, Plugins y Automatizaciones', slug: 'infoproductos-scripts-plugins' },
              { name: 'Recursos Audiovisuales y Presets', slug: 'infoproductos-recursos-audiovisuales' },
              { name: 'Otros Infoproductos (Especificar)', slug: 'otros-infoproductos-especificar' },
            ],
          },
        ],
      },
    ],
  },
];

export const MASTER_CATEGORY_SLUGS = new Set<string>();
for (const branch of MASTER_TAXONOMY) {
  for (const root of branch.roots) {
    MASTER_CATEGORY_SLUGS.add(root.slug);
    for (const sub of root.children || []) {
      MASTER_CATEGORY_SLUGS.add(sub.slug);
      for (const leaf of sub.children || []) {
        MASTER_CATEGORY_SLUGS.add(leaf.slug);
      }
    }
  }
}

const normalize = (value: string): string =>
  value
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');

const resolveLegacyTargetSlug = (name: string): string => {
  const n = normalize(name);

  if (n.includes('celular') || n.includes('smartphone') || n.includes('telefono')) {
    return 'tecnologia-celulares-smartphones';
  }
  if (n.includes('computacion') || n.includes('notebook') || n.includes('pc')) {
    return 'tecnologia-computacion';
  }
  if (n.includes('tecnologia') || n.includes('electronica')) {
    return 'tecnologia';
  }
  if (n.includes('auto') || n.includes('camioneta')) {
    return 'vehiculos-autos-camionetas';
  }
  if (n.includes('moto')) {
    return 'vehiculos-motos';
  }
  if (n.includes('vehiculo') || n.includes('rodado')) {
    return 'vehiculos';
  }
  if (n.includes('hogar') || n.includes('mueble') || n.includes('jardin')) {
    return 'hogar-muebles-jardin';
  }
  if (n.includes('herramienta') || n.includes('construccion')) {
    return 'herramientas-construccion';
  }
  if (n.includes('electrodomestico') || n.includes('climatizacion')) {
    return 'electrodomesticos';
  }
  if (n.includes('ropa') || n.includes('indumentaria') || n.includes('calzado') || n.includes('moda')) {
    return 'indumentaria-calzado';
  }
  if (n.includes('deporte') || n.includes('fitness') || n.includes('gimnasio')) {
    return 'deportes-fitness';
  }
  if (n.includes('alimento') || n.includes('regional') || n.includes('mascota') || n.includes('yerba')) {
    return 'alimentos-regionales-mascotas';
  }
  if (n.includes('flete') || n.includes('mudanza') || n.includes('transporte')) {
    return 'servicios-logistica-fletes';
  }
  if (n.includes('servicio') || n.includes('oficio')) {
    return 'servicios-profesionales-oficios';
  }
  if (n.includes('curso') || n.includes('capacitacion')) {
    return 'infoproductos-capacitaciones';
  }
  if (n.includes('ebook') || n.includes('guia') || n.includes('plantilla')) {
    return 'infoproductos-guias-plantillas';
  }
  if (n.includes('infoproducto') || n.includes('digital')) {
    return 'infoproductos-cursos';
  }

  return 'otros-productos-especificar';
};

export async function ensureMasterCategories(prisma: PrismaClient): Promise<void> {
  try {
    let upsertedCount = 0;

    for (const branch of MASTER_TAXONOMY) {
      for (const root of branch.roots) {
        const savedRoot = await prisma.category.upsert({
          where: { slug: root.slug },
          update: {
            name: root.name,
            level: 1,
            storeType: branch.storeType,
            parentId: null,
          },
          create: {
            name: root.name,
            slug: root.slug,
            level: 1,
            storeType: branch.storeType,
            parentId: null,
          },
        });
        upsertedCount++;

        for (const sub of root.children || []) {
          const savedSub = await prisma.category.upsert({
            where: { slug: sub.slug },
            update: {
              name: sub.name,
              level: 2,
              storeType: branch.storeType,
              parentId: savedRoot.id,
            },
            create: {
              name: sub.name,
              slug: sub.slug,
              level: 2,
              storeType: branch.storeType,
              parentId: savedRoot.id,
            },
          });
          upsertedCount++;

          for (const leaf of sub.children || []) {
            await prisma.category.upsert({
              where: { slug: leaf.slug },
              update: {
                name: leaf.name,
                level: 3,
                storeType: branch.storeType,
                parentId: savedSub.id,
              },
              create: {
                name: leaf.name,
                slug: leaf.slug,
                level: 3,
                storeType: branch.storeType,
                parentId: savedSub.id,
              },
            });
            upsertedCount++;
          }
        }
      }
    }

    // Consolidación idempotente de categorías legadas/duplicadas (Task 63A.1)
    const masterBySlug = new Map<string, string>();
    const masterRecords = await prisma.category.findMany({
      where: { slug: { in: Array.from(MASTER_CATEGORY_SLUGS) } },
      select: { id: true, slug: true },
    });
    for (const rec of masterRecords) {
      masterBySlug.set(rec.slug, rec.id);
    }

    const legacyCategories = await prisma.category.findMany({
      where: { slug: { notIn: Array.from(MASTER_CATEGORY_SLUGS) } },
      orderBy: { level: 'desc' },
      select: { id: true, name: true, slug: true },
    });

    let migratedProducts = 0;
    let cleanedLegacyNodes = 0;

    for (const legacy of legacyCategories) {
      const targetSlug = resolveLegacyTargetSlug(legacy.name);
      const targetId = masterBySlug.get(targetSlug);

      if (targetId && targetId !== legacy.id) {
        const moved = await prisma.product.updateMany({
          where: { categoryId: legacy.id },
          data: { categoryId: targetId },
        });
        migratedProducts += moved.count;
      }

      const remainingProducts = await prisma.product.count({
        where: { categoryId: legacy.id },
      });
      const remainingChildren = await prisma.category.count({
        where: { parentId: legacy.id },
      });

      if (remainingProducts === 0 && remainingChildren === 0) {
        await prisma.category.delete({ where: { id: legacy.id } }).catch(() => {});
        cleanedLegacyNodes++;
      }
    }

    console.log(
      `🌳 [Taxonomy]: Catálogo maestro sincronizado (${upsertedCount} nodos oficiales, ${migratedProducts} productos reasignados, ${cleanedLegacyNodes} duplicados depurados).`
    );
  } catch (error) {
    console.error('⚠️ [Taxonomy]: Error sincronizando árbol de categorías:', error);
  }
}

if (require.main === module) {
  const prisma = new PrismaClient();
  ensureMasterCategories(prisma)
    .catch((err) => {
      console.error(err);
      process.exit(1);
    })
    .finally(async () => {
      await prisma.$disconnect();
    });
}