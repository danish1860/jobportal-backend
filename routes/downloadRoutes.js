const express = require("express");
const JobApplicant = require("../db/JobApplicant");

const router = express.Router();

// GET /host/resume/<applicantId>
router.get("/resume/:applicantId", async (req, res) => {
  try {
    const applicant = await JobApplicant.findById(req.params.applicantId);
    if (!applicant?.resume) return res.status(404).json({ message: "Resume not found" });

    res.redirect(applicant.resume);                    // 302 to Cloudinary
  } catch (err) {
    console.error("Resume redirect error:", err);
    res.status(500).json({ message: "Server error" });
  }
});

// GET /host/profile/<applicantId>
router.get("/profile/:applicantId", async (req, res) => {
  try {
    const applicant = await JobApplicant.findById(req.params.applicantId);
    if (!applicant?.profile) return res.status(404).json({ message: "Profile not found" });

    res.redirect(applicant.profile);
  } catch (err) {
    console.error("Profile redirect error:", err);
    res.status(500).json({ message: "Server error" });
  }
});

module.exports = router;

