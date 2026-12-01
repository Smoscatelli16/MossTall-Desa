"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.ensureMasterCategories = ensureMasterCategories;
// prisma/seedCategories.ts
const client_1 = require("@prisma/client");
const MASTER_TAXONOMY = [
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
async function ensureMasterCategories(prisma) {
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
        // Compatibilidad hacia atrás: actualizar nivel/storeType de categorías previas que sigan referenciadas
        const legacyCategories = await prisma.category.findMany({
            select: { id: true, name: true, parentId: true },
        });
        for (const cat of legacyCategories) {
            const lower = cat.name.toLowerCase();
            const inferredStoreType = lower.includes('servicio') || lower.includes('oficio')
                ? 'SERVICIO'
                : lower.includes('infoproducto') || lower.includes('digital') || lower.includes('curso')
                    ? 'INFOPRODUCTO'
                    : 'PRODUCTO';
            await prisma.category
                .update({
                where: { id: cat.id },
                data: {
                    level: cat.parentId ? 2 : 1,
                    storeType: inferredStoreType,
                },
            })
                .catch(() => { });
        }
        console.log(`🌳 [Taxonomy]: Catálogo maestro sincronizado (${upsertedCount} nodos activos).`);
    }
    catch (error) {
        console.error('⚠️ [Taxonomy]: Error sincronizando árbol de categorías:', error);
    }
}
if (require.main === module) {
    const prisma = new client_1.PrismaClient();
    ensureMasterCategories(prisma)
        .catch((err) => {
        console.error(err);
        process.exit(1);
    })
        .finally(async () => {
        await prisma.$disconnect();
    });
}
