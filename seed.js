'use strict';
const S = require('./store');
const base = process.env.BASE_URL || `http://localhost:${process.env.PORT || 3000}`;
const name = process.argv[2] || "Mama Tayo's Kitchen";
const area = process.argv[3] || 'Lekki, Lagos';
const c = S.createRestaurant({ name, area, reward: 'Free small chops platter', reviewUrl: process.argv[4] || '' });
console.log(`Created ${name}\n  Guest page (put this in the QR code): ${base}/r/${c.slug}\n  Owner dashboard: ${base}/owner/${c.slug}\n  Owner key (shown once, save it): ${c.ownerKey}`);
