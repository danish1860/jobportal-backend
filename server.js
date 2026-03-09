require("dotenv").config();
const express = require("express");
const bodyParser = require("body-parser");
const mongoose = require("mongoose");
const passportConfig = require("./lib/passportConfig");
const cors = require("cors");
const fs = require("fs");

const app = express();

// 📁 Ensure upload directories exist
["./public", "./public/resume", "./public/profile"].forEach((dir) => {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir);
});

// 🌐 Middleware
app.use(cors());
app.use(express.json());
app.use(bodyParser.urlencoded({ extended: true }));
app.use(passportConfig.initialize());

// 📦 Routes
app.use("/auth", require("./routes/authRoutes"));
app.use("/api", require("./routes/apiRoutes"));
app.use("/upload", require("./routes/uploadRoutes"));
app.use("/host", require("./routes/downloadRoutes"));

// 🛠️ Error handling middleware
app.use((err, req, res, next) => {
  console.error("Unhandled Error:", err.message);
  res.status(400).json({ error: "Invalid JSON body." });
});

// 🌍 MongoDB Connection
const DB_URL = process.env.DB_URL || "mongodb://localhost:27017/jobPortal";
console.log("🌐 DB_URL seen by server:", process.env.DB_URL);

mongoose
  .connect(DB_URL, {
    useNewUrlParser: true,
    useUnifiedTopology: true,
  })
  .then(() => {
    console.log("✅ Connected to MongoDB");

    // 🧠 Log which DB you're connected to
    console.log(`📦 Using database: ${mongoose.connection.name}`);

    const PORT = process.env.PORT || 4444;
    app.listen(PORT, () => {
      console.log(`🚀 Server running at port ${PORT}`);
    });
  })
  .catch((err) => {
    console.error("❌ MongoDB connection failed:", err.message);
  });
