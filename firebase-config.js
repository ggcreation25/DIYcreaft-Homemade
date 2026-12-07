/**
 * ===================================================================
 * Firebase v10+ Modular SDK Configuration (ES Modules via Official CDN)
 * ===================================================================
 * No build step or bundler needed. Imports directly in vanilla JavaScript.
 */

import { initializeApp, getApps, getApp } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js";
import { getAuth } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
import { getFirestore } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";

// Your Firebase Web Project Configuration
export const firebaseConfig = {
  apiKey: "AIzaSyAmF9iuT55OEJRedcLh36FMr4WXGbR2XwY",
  authDomain: "login-page-f8c8b.firebaseapp.com",
  projectId: "login-page-f8c8b",
  storageBucket: "login-page-f8c8b.firebasestorage.app",
  messagingSenderId: "635219635407",
  appId: "1:635219635407:web:63fec466b4dffa801bdbba",
  measurementId: "G-ZL74L0YHPY"
};

// Singleton initialization
export const app = !getApps().length ? initializeApp(firebaseConfig) : getApp();
export const auth = getAuth(app);
export const db = getFirestore(app);
