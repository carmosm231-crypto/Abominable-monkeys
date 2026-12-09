// Public Firebase web configuration for Abominable Monkeys.
// This is safe to ship in the website: it only identifies the project. Access is controlled by
// Firebase Authentication and the Firestore security rules, never by keeping this secret.
window.AM_FIREBASE_CONFIG = {
  apiKey: "AIzaSyDgx8S3INaa0V2oSmcDFtSTCmVST7AsV_I",
  authDomain: "abominable-monkeys-109f3.firebaseapp.com",
  projectId: "abominable-monkeys-109f3",
  storageBucket: "abominable-monkeys-109f3.firebasestorage.app",
  messagingSenderId: "934105124321",
  appId: "1:934105124321:web:db488ec633be3adba996a0"
};
window.AM_FIREBASE_SDK = "13.4.0";

// Your game server's address on Render (fill in after Render gives you the name). Keep the "wss://" and the "/ws" at the end.
window.AM_SERVER_URL = "wss://abominable-monkeys-server.onrender.com/ws";
