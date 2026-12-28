// Cấu hình web app Firebase (thông tin công khai, không phải secret).
export const firebaseConfig = {
  apiKey: "AIzaSyAt9WOU3XGbu6rFxfvmxQoTzhOVGmdbEgE",
  authDomain: "learn-academy-1b3e2d.firebaseapp.com",
  projectId: "learn-academy-1b3e2d",
  storageBucket: "learn-academy-1b3e2d.firebasestorage.app",
  messagingSenderId: "612266621559",
  appId: "1:612266621559:web:d68d5105b5683b58462472",
};

// Chỉ dùng để hiện/ẩn giao diện quản trị. Quyền thật nằm trong firestore.rules.
export const ADMIN_EMAILS = ["lequoctrang4@gmail.com", "anhlt1@athena.studio"];
