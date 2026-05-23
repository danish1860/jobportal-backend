const express  = require("express");
const multer   = require("multer");
const jwtAuth  = require("../lib/jwtAuth");
const { resumeStorage, profileStorage } = require("../utils/cloudinaryConfig");
const JobApplicant = require("../db/JobApplicant");
const Recruiter = require("../db/Recruiter");

const router = express.Router();

// =========== Resume ===========
router.post(
  "/resume",
  jwtAuth,                                
  multer({ storage: resumeStorage }).single("file"),
  async (req, res) => {
    if (!req.file) return res.status(400).json({ message: "Invalid file" });

    try {
      
      await JobApplicant.findOneAndUpdate(
        { userId: req.user._id },
        { resume: req.file.path },
        { new: true, upsert: false }
      );

      res.json({ message: "Resume uploaded", url: req.file.path });
    } catch (err) {
      console.error("Error saving resume URL:", err);
      res.status(500).json({ message: "DB error" });
    }
  }
);

// =========== Profile photo ===========
router.post(
  "/profile",
  jwtAuth,
  multer({ storage: profileStorage }).single("file"),
  async (req, res) => {
    if (!req.file) return res.status(400).json({ message: "Invalid file" });

    try {
      const Model = req.user.type === "recruiter" ? Recruiter : JobApplicant;
      await Model.findOneAndUpdate(
        { userId: req.user._id },
        { profile: req.file.path },
        { new: true, upsert: false }
      );

      res.json({ message: "Profile photo uploaded", url: req.file.path });
    } catch (err) {
      console.error("Error saving profile URL:", err);
      res.status(500).json({ message: "DB error" });
    }
  }
);

module.exports = router;

