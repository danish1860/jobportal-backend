const express = require("express");
const mongoose = require("mongoose");
const https = require("https");
const jwtAuth = require("../lib/jwtAuth");

const User = require("../db/User");
const JobApplicant = require("../db/JobApplicant");
const Recruiter = require("../db/Recruiter");
// const RecruiterInfo = require("../db/RecruiterInfo");

const Job = require("../db/Job");
const Application = require("../db/Application");
const Rating = require("../db/Rating");
const SavedJob = require("../db/SavedJob");
const Notification = require("../db/Notification");

const router = express.Router();
const GEMINI_API_KEY = process.env.GEMINI_API_KEY || "";
const GEMINI_MODEL = process.env.GEMINI_MODEL || "gemini-2.0-flash";
const chatRateLimits = new Map();

const normalize = (value) =>
  String(value || "")
    .toLowerCase()
    .trim();

const uniqueWords = (items) =>
  [...new Set((items || []).map(normalize).filter(Boolean))];

const calculateMatch = (applicant, job) => {
  const applicantSkills = uniqueWords(applicant?.skills || []);
  const jobSkills = uniqueWords(job?.skillsets || []);
  const matchedSkills = jobSkills.filter((skill) => applicantSkills.includes(skill));
  const missingSkills = jobSkills.filter((skill) => !applicantSkills.includes(skill));
  const skillScore = jobSkills.length
    ? Math.round((matchedSkills.length / jobSkills.length) * 75)
    : 35;
  const ratingScore =
    applicant?.rating && applicant.rating > 0 ? Math.min(15, Math.round(applicant.rating * 3)) : 5;
  const profileScore = Math.min(
    10,
    (applicant?.resume ? 4 : 0) +
      ((applicant?.education || []).length ? 3 : 0) +
      (applicantSkills.length >= 3 ? 3 : applicantSkills.length)
  );
  const score = Math.min(100, skillScore + ratingScore + profileScore);

  return {
    score,
    matchedSkills,
    missingSkills,
    recommendation:
      score >= 80 ? "Strong match" : score >= 60 ? "Good match" : score >= 40 ? "Partial match" : "Low match",
  };
};

const generateSop = ({ applicant, job, tone = "professional" }) => {
  const name = applicant?.name || "I";
  const skills = (applicant?.skills || []).slice(0, 5).join(", ") || "relevant skills";
  const title = job?.title || "this role";
  const company = job?.recruiter?.name || "your organization";

  return `Dear Hiring Team,\n\nI am interested in the ${title} opportunity at ${company}. My background includes ${skills}, and I am confident these strengths can help me contribute quickly to the responsibilities of this role.\n\nWhat attracts me most is the chance to work on meaningful problems while continuing to grow in a ${tone} environment. I bring a strong learning mindset, clear communication, and ownership toward the work I take up.\n\nThank you for considering my application. I would appreciate the opportunity to discuss how my profile fits this position.`;
};

const analyzeApplicantProfile = (applicant) => {
  const skills = uniqueWords(applicant?.skills || []);
  const educationCount = (applicant?.education || []).length;
  const score = Math.min(
    100,
    35 + Math.min(30, skills.length * 5) + (educationCount ? 15 : 0) + (applicant?.resume ? 20 : 0)
  );

  return {
    score,
    strengths: [
      skills.length ? `Skills listed: ${skills.slice(0, 6).join(", ")}` : "Add core technical skills",
      educationCount ? "Education history is present" : "Education history is missing",
      applicant?.resume ? "Resume is uploaded" : "Resume is not uploaded",
    ],
    suggestions: [
      skills.length < 5 ? "Add at least 5 searchable skills to improve matching." : "Keep skills focused on roles you want.",
      !applicant?.resume ? "Upload a PDF resume so recruiters can review your profile." : "Keep your resume updated with recent projects.",
      "Add measurable achievements, project links, and role-specific keywords.",
    ],
  };
};

const generateWithGemini = (prompt) =>
  new Promise((resolve, reject) => {
    if (!GEMINI_API_KEY) {
      return reject(new Error("GEMINI_API_KEY is not configured"));
    }

    const payload = JSON.stringify({
      contents: [
        {
          role: "user",
          parts: [{ text: prompt }],
        },
      ],
      generationConfig: {
        temperature: 0.65,
        maxOutputTokens: 900,
      },
    });

    const request = https.request(
      {
        hostname: "generativelanguage.googleapis.com",
        path: `/v1beta/models/${GEMINI_MODEL}:generateContent`,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(payload),
          "x-goog-api-key": GEMINI_API_KEY,
        },
      },
      (response) => {
        let body = "";
        response.on("data", (chunk) => {
          body += chunk;
        });
        response.on("end", () => {
          try {
            const parsed = JSON.parse(body);
            if (response.statusCode < 200 || response.statusCode >= 300) {
              return reject(new Error(parsed.error?.message || "Gemini request failed"));
            }

            const text = (parsed.candidates?.[0]?.content?.parts || [])
              .map((part) => part.text)
              .filter(Boolean)
              .join("\n")
              .trim();

            if (!text) {
              return reject(new Error("Gemini returned an empty response"));
            }

            resolve(text);
          } catch (err) {
            reject(err);
          }
        });
      }
    );

    request.setTimeout(10000, () => {
      request.destroy();
      reject(new Error("Gemini request timed out"));
    });
    request.on("error", reject);
    request.write(payload);
    request.end();
  });

const chatRateLimit = (req, res, next) => {
  const key = req.ip || "anonymous";
  const now = Date.now();
  const windowMs = 60 * 1000;
  const maxRequests = 12;
  const current = chatRateLimits.get(key) || [];
  const recent = current.filter((time) => now - time < windowMs);

  if (recent.length >= maxRequests) {
    return res.status(429).json({ message: "Too many chat messages. Please wait a moment." });
  }

  recent.push(now);
  chatRateLimits.set(key, recent);
  next();
};

const getJobQueryOptions = (query = {}) => {
  const findParams = {};
  const sortParams = {};

  if (query.q && query.q.trim()) {
    findParams.title = {
      $regex: new RegExp(query.q.trim(), "i"),
    };
  }

  if (query.jobType) {
    const jobTypes = Array.isArray(query.jobType) ? query.jobType : [query.jobType];
    findParams.jobType = { $in: jobTypes };
  }

  if (query.salaryMin || query.salaryMax) {
    findParams.salary = {};
    if (query.salaryMin) {
      findParams.salary.$gte = parseInt(query.salaryMin);
    }
    if (query.salaryMax) {
      findParams.salary.$lte = parseInt(query.salaryMax);
    }
  }

  if (query.duration) {
    findParams.duration = { $lt: parseInt(query.duration) };
  }

  if (query.asc) {
    const fields = Array.isArray(query.asc) ? query.asc : [query.asc];
    fields.forEach((key) => (sortParams[key] = 1));
  }

  if (query.desc) {
    const fields = Array.isArray(query.desc) ? query.desc : [query.desc];
    fields.forEach((key) => (sortParams[key] = -1));
  }

  return { findParams, sortParams };
};

const getJobsWithRecruiters = async (findParams, sortParams) => {
  const pipeline = [
    {
      $lookup: {
        from: "recruiterinfos",
        localField: "userId",
        foreignField: "userId",
        as: "recruiter",
      },
    },
    {
      $unwind: {
        path: "$recruiter",
        preserveNullAndEmptyArrays: true,
      },
    },
    { $match: findParams || {} },
  ];

  if (Object.keys(sortParams).length > 0) {
    pipeline.push({ $sort: sortParams });
  }

  return Job.aggregate(pipeline);
};

router.get("/public/jobs", async (req, res) => {
  try {
    const { findParams, sortParams } = getJobQueryOptions(req.query);
    const jobs = await getJobsWithRecruiters(findParams, sortParams);
    res.json(jobs || []);
  } catch (err) {
    res.status(500).json({ message: "Something went wrong", error: err.message });
  }
});

router.get("/public/jobs/:id", async (req, res) => {
  try {
    const job = await Job.findOne({ _id: req.params.id });
    if (!job) {
      return res.status(404).json({ message: "Job does not exist" });
    }

    const recruiter = await Recruiter.findOne({ userId: job.userId });
    const similarJobs = await Job.find({
      _id: { $ne: job._id },
      deadline: { $gt: new Date() },
      $or: [
        { jobType: job.jobType },
        { skillsets: { $in: job.skillsets || [] } },
        { userId: job.userId },
      ],
    })
      .sort({ dateOfPosting: -1 })
      .limit(4);

    res.json({
      ...job.toObject(),
      recruiter,
      similarJobs,
    });
  } catch (err) {
    res.status(400).json({ message: "Error loading job", error: err.message });
  }
});

router.post("/ai/chat", chatRateLimit, async (req, res) => {
  try {
    const message = String(req.body.message || "").trim();
    if (!message) {
      return res.status(400).json({ message: "Message is required" });
    }

    const jobs = await Job.find({ deadline: { $gt: new Date() } })
      .sort({ dateOfPosting: -1 })
      .limit(8);
    const jobContext = jobs
      .map(
        (job) =>
          `- ${job.title} | ${job.jobType} | ${job.location || "Remote"} | Rs. ${job.salary}/month | skills: ${(job.skillsets || []).join(", ")}`
      )
      .join("\n");

    const prompt = `You are the job portal assistant for a MERN job board.
Help users with job search, profile preparation, applications, recruiter workflows, and platform navigation.
Keep answers concise, practical, and friendly. If a user asks to apply, explain they must log in or sign up first.
Use these current open jobs when relevant:
${jobContext || "No open jobs available right now."}

User message:
${message}`;

    const reply = await generateWithGemini(prompt).catch((err) => {
      console.error("Gemini chat error:", err.message);
      return "I can help with job search, profiles, applications, and recruiter tasks. Please ask a specific question, and log in or sign up before applying to a job.";
    });

    res.json({ reply });
  } catch (err) {
    res.status(500).json({ message: "Error generating chat response", error: err.message });
  }
});

// To add new job
router.post("/jobs", jwtAuth, (req, res) => {
  const user = req.user;

  if (user.type != "recruiter") {
    res.status(401).json({
      message: "You don't have permissions to add jobs",
    });
    return;
  }

  const data = req.body;

  let job = new Job({
    userId: user._id,
    title: data.title,
    description: data.description,
    location: data.location,
    experienceLevel: data.experienceLevel,
    maxApplicants: data.maxApplicants,
    maxPositions: data.maxPositions,
    dateOfPosting: data.dateOfPosting,
    deadline: data.deadline,
    skillsets: data.skillsets,
    jobType: data.jobType,
    duration: data.duration,
    salary: data.salary,
    rating: data.rating,
  });
// console.log("Job object:", job);

  job
    .save()
    .then(() => {
      res.json({ message: "Job added successfully to the database" });
    })
    .catch((err) => {
      res.status(400).json(err);
    });
});

router.get("/jobs", jwtAuth, async (req, res) => {
  try {
    const user = req.user;
    let findParams = {};
    let sortParams = {};

    // Filter: Own jobs (for recruiter)
    if (user.type === "recruiter" && req.query.myjobs) {
      findParams.userId = user._id;
    }

    // Filter: Search by title
    if (req.query.q && req.query.q.trim()) {
      findParams.title = {
        $regex: new RegExp(req.query.q.trim(), "i"),
      };
    }

    // Filter: Job type
    if (req.query.jobType) {
      const jobTypes = Array.isArray(req.query.jobType)
        ? req.query.jobType
        : [req.query.jobType];
      findParams.jobType = { $in: jobTypes };
    }

    // Filter: Salary
    if (req.query.salaryMin || req.query.salaryMax) {
      findParams.salary = {};
      if (req.query.salaryMin) {
        findParams.salary.$gte = parseInt(req.query.salaryMin);
      }
      if (req.query.salaryMax) {
        findParams.salary.$lte = parseInt(req.query.salaryMax);
      }
    }

    // Filter: Duration
    if (req.query.duration) {
      findParams.duration = { $lt: parseInt(req.query.duration) };
    }

    // Sorting: Ascending
    if (req.query.asc) {
      const fields = Array.isArray(req.query.asc) ? req.query.asc : [req.query.asc];
      fields.forEach((key) => (sortParams[key] = 1));
    }

    // Sorting: Descending
    if (req.query.desc) {
      const fields = Array.isArray(req.query.desc) ? req.query.desc : [req.query.desc];
      fields.forEach((key) => (sortParams[key] = -1));
    }

    // Aggregation Pipeline
    const pipeline = [
      {
        $lookup: {
          from: "recruiterinfos", 
          localField: "userId",
          foreignField: "userId",
          as: "recruiter",
        },
      },
      {
        $unwind: {
          path: "$recruiter",
          preserveNullAndEmptyArrays: true, 
        },
      },
      { $match: findParams || {}  },
    ];

    // Apply sorting if requested
    if (Object.keys(sortParams).length > 0) {
      pipeline.push({ $sort: sortParams });
    }

    console.log("📊 Aggregation Pipeline:", JSON.stringify(pipeline, null, 2));

    const jobs = await Job.aggregate(pipeline);

    if (!jobs || jobs.length === 0) {
      return res.status(404).json({ message: "No job found" });
    }

    if (user.type === "applicant") {
      const applicant = await JobApplicant.findOne({ userId: user._id });
      const savedJobs = await SavedJob.find({ userId: user._id });
      const savedJobIds = savedJobs.map((item) => String(item.jobId));
      return res.json(
        jobs.map((job) => ({
          ...job,
          match: calculateMatch(applicant, job),
          saved: savedJobIds.includes(String(job._id)),
        }))
      );
    }

    res.json(jobs);
    // console.log("✅ Jobs found:", jobs);
  } catch (err) {
    console.error("❌ Error fetching jobs:", err);
    res.status(500).json({ message: "Something went wrong", error: err });
  }
});

router.get("/dashboard", jwtAuth, async (req, res) => {
  try {
    const user = req.user;

    if (user.type === "recruiter") {
    const [jobs, applications, unreadNotifications] = await Promise.all([
        Job.find({ userId: user._id }),
        Application.find({ recruiterId: user._id }),
        Notification.countDocuments({ userId: user._id, read: false }),
      ]);
      const jobAnalytics = jobs
        .map((job) => {
          const related = applications.filter((app) => String(app.jobId) === String(job._id));
          return {
            _id: job._id,
            title: job.title,
            applicants: related.length,
            shortlisted: related.filter((app) => app.status === "shortlisted").length,
            accepted: related.filter((app) => app.status === "accepted").length,
            openPositions: Math.max(0, (job.maxPositions || 0) - (job.acceptedCandidates || 0)),
          };
        })
        .sort((a, b) => b.applicants - a.applicants)
        .slice(0, 5);

      return res.json({
        type: "recruiter",
        stats: {
          jobsPosted: jobs.length,
          totalApplications: applications.length,
          pendingApplications: applications.filter((app) => app.status === "applied").length,
          acceptedCandidates: applications.filter((app) => app.status === "accepted").length,
          unreadNotifications,
        },
        recentApplications: applications.slice(-5).reverse(),
        jobAnalytics,
      });
    }

    const [applicant, applications, savedJobs, unreadNotifications] = await Promise.all([
      JobApplicant.findOne({ userId: user._id }),
      Application.find({ userId: user._id }),
      SavedJob.countDocuments({ userId: user._id }),
      Notification.countDocuments({ userId: user._id, read: false }),
    ]);

    const jobs = await Job.find({ deadline: { $gt: new Date() } }).limit(12);
    const recommendedJobs = jobs
      .map((job) => ({
        ...job.toObject(),
        match: calculateMatch(applicant, job),
      }))
      .sort((a, b) => b.match.score - a.match.score)
      .slice(0, 5);

    res.json({
      type: "applicant",
      stats: {
        totalApplications: applications.length,
        activeApplications: applications.filter((app) =>
          ["applied", "shortlisted"].includes(app.status)
        ).length,
        acceptedApplications: applications.filter((app) => app.status === "accepted").length,
        savedJobs,
        unreadNotifications,
        profileScore: analyzeApplicantProfile(applicant).score,
      },
      profileChecklist: [
        { label: "Add at least 5 skills", done: (applicant?.skills || []).length >= 5 },
        { label: "Upload resume", done: Boolean(applicant?.resume) },
        { label: "Add education history", done: Boolean((applicant?.education || []).length) },
        { label: "Upload profile photo", done: Boolean(applicant?.profile) },
      ],
      recommendedJobs,
    });
  } catch (err) {
    res.status(500).json({ message: "Error loading dashboard", error: err.message });
  }
});

router.get("/saved-jobs", jwtAuth, async (req, res) => {
  try {
    if (req.user.type !== "applicant") {
      return res.status(401).json({ message: "Only applicants can save jobs" });
    }

    const savedJobs = await SavedJob.aggregate([
      { $match: { userId: req.user._id } },
      {
        $lookup: {
          from: "jobs",
          localField: "jobId",
          foreignField: "_id",
          as: "job",
        },
      },
      { $unwind: "$job" },
      {
        $lookup: {
          from: "recruiterinfos",
          localField: "job.userId",
          foreignField: "userId",
          as: "recruiter",
        },
      },
      { $unwind: { path: "$recruiter", preserveNullAndEmptyArrays: true } },
      { $sort: { createdAt: -1 } },
    ]);

    res.json(savedJobs);
  } catch (err) {
    res.status(500).json({ message: "Error loading saved jobs", error: err.message });
  }
});

router.post("/saved-jobs/:jobId", jwtAuth, async (req, res) => {
  try {
    if (req.user.type !== "applicant") {
      return res.status(401).json({ message: "Only applicants can save jobs" });
    }

    await SavedJob.updateOne(
      { userId: req.user._id, jobId: req.params.jobId },
      { $setOnInsert: { userId: req.user._id, jobId: req.params.jobId } },
      { upsert: true }
    );
    res.json({ message: "Job saved successfully" });
  } catch (err) {
    res.status(400).json({ message: "Error saving job", error: err.message });
  }
});

router.delete("/saved-jobs/:jobId", jwtAuth, async (req, res) => {
  try {
    await SavedJob.deleteOne({ userId: req.user._id, jobId: req.params.jobId });
    res.json({ message: "Job removed from saved jobs" });
  } catch (err) {
    res.status(400).json({ message: "Error removing saved job", error: err.message });
  }
});

router.post("/ai/sop", jwtAuth, async (req, res) => {
  try {
    const [applicant, job] = await Promise.all([
      JobApplicant.findOne({ userId: req.user._id }),
      Job.findOne({ _id: req.body.jobId }),
    ]);

    if (!job) {
      return res.status(404).json({ message: "Job does not exist" });
    }

    const recruiter = await Recruiter.findOne({ userId: job.userId });
    const applicantSkills = (applicant?.skills || []).join(", ") || "relevant skills";
    const prompt = `Write a concise, professional statement of purpose for a job application.

Applicant name: ${applicant?.name || "Applicant"}
Applicant skills: ${applicantSkills}
Job title: ${job.title}
Company/recruiter: ${recruiter?.name || "the company"}
Job type: ${job.jobType}
Required skills: ${(job.skillsets || []).join(", ")}

Rules:
- Maximum 220 words.
- No fake experience or unsupported claims.
- Use a confident but natural tone.
- Return only the SOP text.`;

    const sop = await generateWithGemini(prompt).catch(() =>
      generateSop({ applicant, job: { ...job.toObject(), recruiter }, tone: req.body.tone })
    );

    res.json({
      sop,
    });
  } catch (err) {
    res.status(500).json({ message: "Error generating SOP", error: err.message });
  }
});

router.post("/ai/job-description", jwtAuth, async (req, res) => {
  try {
    const data = req.body;
    const skills = (data.skillsets || []).join(", ") || "the required skills";
    const prompt = `Create a polished job description for a job portal listing.

Job title: ${data.title || "Professional"}
Job type: ${data.jobType || "Full Time"}
Location: ${data.location || "Remote"}
Experience level: ${data.experienceLevel || "Any"}
Duration: ${data.duration ? `${data.duration} months` : "Flexible"}
Salary: ${data.salary ? `₹${data.salary} per month` : "Not specified"}
Skills: ${skills}

Rules:
- Use clear sections: Overview, Responsibilities, Requirements.
- Keep it practical and recruiter-ready.
- Avoid exaggerated promises.
- Return only the job description text.`;

    const fallback = `We are hiring a ${data.title || "talented professional"} for a ${
      data.jobType || "Full Time"
    } role. The ideal candidate should be comfortable with ${skills}, communicate clearly, and take ownership of assigned work.\n\nResponsibilities:\n- Build and deliver high-quality work aligned with business goals.\n- Collaborate with team members and stakeholders.\n- Follow clean, maintainable practices and meet agreed timelines.\n\nRequirements:\n- Practical knowledge of ${skills}.\n- Strong problem-solving ability.\n- Willingness to learn and adapt quickly.`;

    const description = await generateWithGemini(prompt).catch((err) => {
      console.error("Gemini job description error:", err.message);
      return fallback;
    });

    res.json({ description });
  } catch (err) {
    res.status(500).json({ message: "Error generating description", error: err.message });
  }
});

router.post("/ai/resume-analysis", jwtAuth, async (req, res) => {
  try {
    const applicant = await JobApplicant.findOne({ userId: req.user._id });
    res.json(analyzeApplicantProfile(applicant));
  } catch (err) {
    res.status(500).json({ message: "Error analyzing profile", error: err.message });
  }
});

// to get info about a particular job
router.get("/jobs/:id", jwtAuth, async (req, res) => {
  try {
    const job = await Job.findOne({ _id: req.params.id });
    if (job == null) {
      return res.status(400).json({
        message: "Job does not exist",
      });
    }

    const recruiter = await Recruiter.findOne({ userId: job.userId });
    let match = null;
    let saved = false;
    const similarJobs = await Job.find({
      _id: { $ne: job._id },
      deadline: { $gt: new Date() },
      $or: [
        { jobType: job.jobType },
        { skillsets: { $in: job.skillsets || [] } },
        { userId: job.userId },
      ],
    })
      .sort({ dateOfPosting: -1 })
      .limit(4);

    if (req.user.type === "applicant") {
      const applicant = await JobApplicant.findOne({ userId: req.user._id });
      match = calculateMatch(applicant, job);
      saved = Boolean(await SavedJob.findOne({ userId: req.user._id, jobId: job._id }));
    }

    res.json({
      ...job.toObject(),
      recruiter,
      match,
      saved,
      similarJobs,
    });
  } catch (err) {
    res.status(400).json(err);
  }
});

// to update info of a particular job
router.put("/jobs/:id", jwtAuth, (req, res) => {
  const user = req.user;
  if (user.type != "recruiter") {
    res.status(401).json({
      message: "You don't have permissions to change the job details",
    });
    return;
  }
  Job.findOne({
    _id: req.params.id,
    userId: user.id,
  })
    .then((job) => {
      if (job == null) {
        res.status(404).json({
          message: "Job does not exist",
        });
        return;
      }
      const data = req.body;
      if (data.maxApplicants) {
        job.maxApplicants = data.maxApplicants;
      }
      if (data.maxPositions) {
        job.maxPositions = data.maxPositions;
      }
      if (data.deadline) {
        job.deadline = data.deadline;
      }
      job
        .save()
        .then(() => {
          res.json({
            message: "Job details updated successfully",
          });
        })
        .catch((err) => {
          res.status(400).json(err);
        });
    })
    .catch((err) => {
      res.status(400).json(err);
    });
});

// to delete a job
router.delete("/jobs/:id", jwtAuth, (req, res) => {
  const user = req.user;
  if (user.type != "recruiter") {
    res.status(401).json({
      message: "You don't have permissions to delete the job",
    });
    return;
  }
  Job.findOneAndDelete({
    _id: req.params.id,
    userId: user.id,
  })
    .then((job) => {
      if (job === null) {
        res.status(401).json({
          message: "You don't have permissions to delete the job",
        });
        return;
      }
      res.json({
        message: "Job deleted successfully",
      });
    })
    .catch((err) => {
      res.status(400).json(err);
    });
});

// get user's personal details
router.get("/user", jwtAuth, (req, res) => {
  const user = req.user;
  if (user.type === "recruiter") {
    Recruiter.findOne({ userId: user._id })
      .then((recruiter) => {
        if (recruiter == null) {
          res.status(404).json({
            message: "User does not exist",
          });
          return;
        }
        res.json(recruiter);
      })
      .catch((err) => {
        res.status(400).json(err);
      });
  } else {
    JobApplicant.findOne({ userId: user._id })
      .then((jobApplicant) => {
        if (jobApplicant == null) {
          res.status(404).json({
            message: "User does not exist",
          });
          return;
        }
        res.json(jobApplicant);
      })
      .catch((err) => {
        res.status(400).json(err);
      });
  }
});

// get user details from id
router.get("/user/:id", jwtAuth, (req, res) => {
  User.findOne({ _id: req.params.id })
    .then((userData) => {
      if (userData === null) {
        res.status(404).json({
          message: "User does not exist",
        });
        return;
      }

      if (userData.type === "recruiter") {
        Recruiter.findOne({ userId: userData._id })
          .then((recruiter) => {
            if (recruiter === null) {
              res.status(404).json({
                message: "User does not exist",
              });
              return;
            }
            res.json(recruiter);
          })
          .catch((err) => {
            res.status(400).json(err);
          });
      } else {
        JobApplicant.findOne({ userId: userData._id })
          .then((jobApplicant) => {
            if (jobApplicant === null) {
              res.status(404).json({
                message: "User does not exist",
              });
              return;
            }
            res.json(jobApplicant);
          })
          .catch((err) => {
            res.status(400).json(err);
          });
      }
    })
    .catch((err) => {
      res.status(400).json(err);
    });
});

// update user details
router.put("/user", jwtAuth, (req, res) => {
  const user = req.user;
  const data = req.body;
  if (user.type == "recruiter") {
    Recruiter.findOne({ userId: user._id })
      .then((recruiter) => {
        if (recruiter == null) {
          res.status(404).json({
            message: "User does not exist",
          });
          return;
        }
        if (data.name) {
          recruiter.name = data.name;
        }
        if (data.contactNumber) {
          recruiter.contactNumber = data.contactNumber;
        }
        if (data.bio) {
          recruiter.bio = data.bio;
        }
        if(data.profile){
          recruiter.profile = data.profile;
        }
        recruiter
          .save()
          .then(() => {
            res.json({
              message: "User information updated successfully",
            });
          })
          .catch((err) => {
            res.status(400).json(err);
          });
      })
      .catch((err) => {
        res.status(400).json(err);
      });
  } else {
    JobApplicant.findOne({ userId: user._id })
      .then((jobApplicant) => {
        if (jobApplicant == null) {
          res.status(404).json({
            message: "User does not exist",
          });
          return;
        }
        if (data.name) {
          jobApplicant.name = data.name;
        }
        if (data.education) {
          jobApplicant.education = data.education;
        }
        if (data.skills) {
          jobApplicant.skills = data.skills;
        }
        if (data.resume) {
          jobApplicant.resume = data.resume;
        }
        if (data.profile) {
          jobApplicant.profile = data.profile;
        }
        console.log(jobApplicant);
        jobApplicant
          .save()
          .then(() => {
            res.json({
              message: "User information updated successfully",
            });
          })
          .catch((err) => {
            res.status(400).json(err);
          });
      })
      .catch((err) => {
        res.status(400).json(err);
      });
  }
});

// apply for a job [todo: test: done]

router.post("/jobs/:id/applications", jwtAuth, (req, res) => {
  const user = req.user;
  if (user.type != "applicant") {
    res.status(401).json({
      message: "You don't have permissions to apply for a job",
    });
    return;
  }
  const data = req.body;
  const jobId = req.params.id;



  Application.findOne({
    userId: user._id,
    jobId: jobId,
    status: {
      $nin: ["deleted", "accepted", "cancelled"],
    },
  })
    .then((appliedApplication) => {
      console.log(appliedApplication);
      if (appliedApplication !== null) {
        res.status(400).json({
          message: "You have already applied for this job",
        });
        return;
      }

      Job.findOne({ _id: jobId })
        .then((job) => {
          if (job === null) {
            res.status(404).json({
              message: "Job does not exist",
            });
            return;
          }
          Application.countDocuments({
            jobId: jobId,
            status: {
              $nin: ["rejected", "deleted", "cancelled", "finished"],
            },
          })
            .then((activeApplicationCount) => {
              if (activeApplicationCount < job.maxApplicants) {
                Application.countDocuments({
                  userId: user._id,
                  status: {
                    $nin: ["rejected", "deleted", "cancelled", "finished"],
                  },
                })
                  .then((myActiveApplicationCount) => {
                    if (myActiveApplicationCount < 10) {
                      Application.countDocuments({
                        userId: user._id,
                        status: "accepted",
                      }).then((acceptedJobs) => {
                        if (acceptedJobs === 0) {
                          const application = new Application({
                            userId: user._id,
                            recruiterId: job.userId,
                            jobId: job._id,
                            status: "applied",
                            sop: data.sop,
                          });
                          application
                            .save()
                            .then(async () => {
                              await Notification.create({
                                userId: job.userId,
                                title: "New application",
                                message: `${user.email || "An applicant"} applied for ${job.title}`,
                                type: "application",
                              });
                              res.json({
                                message: "Job application successful",
                              });
                            })
                            .catch((err) => {
                              res.status(400).json(err);
                            });
                        } else {
                          res.status(400).json({
                            message:
                              "You already have an accepted job. Hence you cannot apply.",
                          });
                        }
                      });
                    } else {
                      res.status(400).json({
                        message:
                          "You have 10 active applications. Hence you cannot apply.",
                      });
                    }
                  })
                  .catch((err) => {
                    res.status(400).json(err);
                  });
              } else {
                res.status(400).json({
                  message: "Application limit reached",
                });
              }
            })
            .catch((err) => {
              res.status(400).json(err);
            });
        })
        .catch((err) => {
          res.status(400).json(err);
        });
    })
    .catch((err) => {
      res.json(400).json(err);
    });
});

// recruiter gets applications for a particular job [pagination] [todo: test: done]
router.get("/jobs/:id/applications", jwtAuth, (req, res) => {
  const user = req.user;
  if (user.type != "recruiter") {
    res.status(401).json({
      message: "You don't have permissions to view job applications",
    });
    return;
  }
  const jobId = req.params.id;

  let findParams = {
    jobId: jobId,
    recruiterId: user._id,
  };

  let sortParams = {};

  if (req.query.status) {
    findParams = {
      ...findParams,
      status: req.query.status,
    };
  }

  Application.find(findParams)
    .collation({ locale: "en" })
    .sort(sortParams)
    .then((applications) => {
      res.json(applications);
    })
    .catch((err) => {
      res.status(400).json(err);
    });
});

// recruiter/applicant gets all his applications [pagination]
router.get("/applications", jwtAuth, (req, res) => {
  const user = req.user;

  Application.aggregate([
    {
      $lookup: {
        from: "jobapplicantinfos",
        localField: "userId",
        foreignField: "userId",
        as: "applicant",
      },
    },
    { $unwind: "$applicant" },
    {
      $lookup: {
        from: "jobs",
        localField: "jobId",
        foreignField: "_id",
        as: "job",
      },
    },
    { $unwind: "$job" },
    {
      $lookup: {
        from: "recruiterinfos",
        localField: "recruiterId",
        foreignField: "userId",
        as: "recruiter",
      },
    },
    { $unwind: "$recruiter" },
    {
      $match: {
        [user.type === "recruiter" ? "recruiterId" : "userId"]: user._id,
      },
    },
    {
      $sort: {
        dateOfApplication: -1,
      },
    },
  ])
    .then((applications) => {
        console.log("USER:", user);
        console.log("APPLICATIONS:", applications);
      res.json(applications);
    })
    .catch((err) => {
      res.status(400).json(err);
    });
});

// update status of application: [Applicant: Can cancel, Recruiter: Can do everything] [todo: test: done]
router.put("/applications/:id", jwtAuth, (req, res) => {
  const user = req.user;
  const id = req.params.id;
  const status = req.body.status;

  if (user.type === "recruiter") {
    if (status === "accepted") {
      Application.findOne({
        _id: id,
        recruiterId: user._id,
      })
        .then((application) => {
          if (application === null) {
            res.status(404).json({
              message: "Application not found",
            });
            return;
          }

          Job.findOne({
            _id: application.jobId,
            userId: user._id,
          }).then((job) => {
            if (job === null) {
              res.status(404).json({
                message: "Job does not exist",
              });
              return;
            }

            Application.countDocuments({
              recruiterId: user._id,
              jobId: job._id,
              status: "accepted",
            }).then((activeApplicationCount) => {
              if (activeApplicationCount < job.maxPositions) {
                // accepted
                application.status = status;
                application.dateOfJoining = req.body.dateOfJoining;
                application
                  .save()
                  .then(() => {
                    Application.updateMany(
                      {
                        _id: {
                          $ne: application._id,
                        },
                        userId: application.userId,
                        status: {
                          $nin: [
                            "rejected",
                            "deleted",
                            "cancelled",
                            "accepted",
                            "finished",
                          ],
                        },
                      },
                      {
                        $set: {
                          status: "cancelled",
                        },
                      },
                      { multi: true }
                    )
                      .then(() => {
                        if (status === "accepted") {
                          Job.findOneAndUpdate(
                            {
                              _id: job._id,
                              userId: user._id,
                            },
                            {
                              $set: {
                                acceptedCandidates: activeApplicationCount + 1,
                              },
                            }
                          )
                            .then(() => {
                              Notification.create({
                                userId: application.userId,
                                title: "Application accepted",
                                message: `Your application for ${job.title} was accepted`,
                                type: "application",
                              }).catch(() => {});
                              res.json({
                                message: `Application ${status} successfully`,
                              });
                            })
                            .catch((err) => {
                              res.status(400).json(err);
                            });
                        } else {
                          res.json({
                            message: `Application ${status} successfully`,
                          });
                        }
                      })
                      .catch((err) => {
                        res.status(400).json(err);
                      });
                  })
                  .catch((err) => {
                    res.status(400).json(err);
                  });
              } else {
                res.status(400).json({
                  message: "All positions for this job are already filled",
                });
              }
            });
          });
        })
        .catch((err) => {
          res.status(400).json(err);
        });
    } else {
      Application.findOneAndUpdate(
        {
          _id: id,
          recruiterId: user._id,
          status: {
            $nin: ["rejected", "deleted", "cancelled"],
          },
        },
        {
          $set: {
            status: status,
          },
        }
      )
        .then((application) => {
          if (application === null) {
            res.status(400).json({
              message: "Application status cannot be updated",
            });
            return;
          }
          Notification.create({
            userId: application.userId,
            title: "Application updated",
            message: `Your application status changed to ${status}`,
            type: "application",
          }).catch(() => {});
          if (status === "finished") {
            res.json({
              message: `Job ${status} successfully`,
            });
          } else {
            res.json({
              message: `Application ${status} successfully`,
            });
          }
        })
        .catch((err) => {
          res.status(400).json(err);
        });
    }
  } else {
    if (status === "cancelled") {
      console.log(id);
      console.log(user._id);
      Application.findOneAndUpdate(
        {
          _id: id,
          userId: user._id,
        },
        {
          $set: {
            status: status,
          },
        }
      )
        .then((tmp) => {
          console.log(tmp);
          res.json({
            message: `Application ${status} successfully`,
          });
        })
        .catch((err) => {
          res.status(400).json(err);
        });
    } else {
      res.status(401).json({
        message: "You don't have permissions to update job status",
      });
    }
  }
});

// get a list of final applicants for all his jobs : recruiter
router.get("/applicants", jwtAuth, (req, res) => {
  const user = req.user;

  if (user.type !== "recruiter") {
    return res.status(400).json({
      message: "You are not allowed to access applicants list",
    });
  }

  let findParams = {
    recruiterId: user._id,
  };

  if (req.query.jobId) {
    console.log("Received jobId:", req.query.jobId);
    try {
      findParams.jobId = new mongoose.Types.ObjectId(req.query.jobId);
    } catch (err) {
      console.error("Invalid jobId format:", err.message);
      return res.status(400).json({ message: "Invalid jobId format" });
    }
  }

  if (req.query.status) {
    if (Array.isArray(req.query.status)) {
      findParams.status = { $in: req.query.status };
    } else {
      findParams.status = req.query.status;
    }
  }

  let sortParams = {};

  if (!req.query.asc && !req.query.desc) {
    sortParams._id = 1;
  }

  if (req.query.asc) {
    if (Array.isArray(req.query.asc)) {
      req.query.asc.forEach((key) => {
        sortParams[key] = 1;
      });
    } else {
      sortParams[req.query.asc] = 1;
    }
  }

  if (req.query.desc) {
    if (Array.isArray(req.query.desc)) {
      req.query.desc.forEach((key) => {
        sortParams[key] = -1;
      });
    } else {
      sortParams[req.query.desc] = -1;
    }
  }

  console.log("Final findParams:", findParams);
  console.log("Final sortParams:", sortParams);

  Application.aggregate([
    {
      $lookup: {
        from: "jobapplicantinfos",
        localField: "userId",
        foreignField: "userId",
        as: "jobApplicant",
      },
    },
    { $unwind: "$jobApplicant" },
    {
      $lookup: {
        from: "jobs",
        localField: "jobId",
        foreignField: "_id",
        as: "job",
      },
    },
    { $unwind: "$job" },
    { $match: findParams },
    { $sort: sortParams },
  ])
    .then((applications) => {
      console.log("Applications found:", applications.length);
      if (applications.length === 0) {
        return res.status(404).json({
          message: "No applicants found",
        });
      }
      res.json(
        applications.map((application) => ({
          ...application,
          match: calculateMatch(application.jobApplicant, application.job),
        }))
      );
    })
    .catch((err) => {
      console.error("Error fetching applicants:", err);
      res.status(400).json(err);
    });
});

// to add or update a rating [todo: test]
router.put("/rating", jwtAuth, (req, res) => {
  const user = req.user;
  const data = req.body;
  if (user.type === "recruiter") {
    // can rate applicant
    Rating.findOne({
      senderId: user._id,
      receiverId: data.applicantId,
      category: "applicant",
    })
      .then((rating) => {
        if (rating === null) {
          console.log("new rating");
          Application.countDocuments({
            userId: data.applicantId,
            recruiterId: user._id,
            status: {
              $in: ["accepted", "finished"],
            },
          })
            .then((acceptedApplicant) => {
              if (acceptedApplicant > 0) {
                // add a new rating

                rating = new Rating({
                  category: "applicant",
                  receiverId: data.applicantId,
                  senderId: user._id,
                  rating: data.rating,
                });

                rating
                  .save()
                  .then(() => {
                    // get the average of ratings
                    Rating.aggregate([
                      {
                        $match: {
                          receiverId: mongoose.Types.ObjectId(data.applicantId),
                          category: "applicant",
                        },
                      },
                      {
                        $group: {
                          _id: {},
                          average: { $avg: "$rating" },
                        },
                      },
                    ])
                      .then((result) => {
                        // update the user's rating
                        if (result === null) {
                          res.status(400).json({
                            message: "Error while calculating rating",
                          });
                          return;
                        }
                        const avg = result[0].average;

                        JobApplicant.findOneAndUpdate(
                          {
                            userId: data.applicantId,
                          },
                          {
                            $set: {
                              rating: avg,
                            },
                          }
                        )
                          .then((applicant) => {
                            if (applicant === null) {
                              res.status(400).json({
                                message:
                                  "Error while updating applicant's average rating",
                              });
                              return;
                            }
                            res.json({
                              message: "Rating added successfully",
                            });
                          })
                          .catch((err) => {
                            res.status(400).json(err);
                          });
                      })
                      .catch((err) => {
                        res.status(400).json(err);
                      });
                  })
                  .catch((err) => {
                    res.status(400).json(err);
                  });
              } else {
                // you cannot rate
                res.status(400).json({
                  message:
                    "Applicant didn't worked under you. Hence you cannot give a rating.",
                });
              }
            })
            .catch((err) => {
              res.status(400).json(err);
            });
        } else {
          rating.rating = data.rating;
          rating
            .save()
            .then(() => {
              // get the average of ratings
              Rating.aggregate([
                {
                  $match: {
                    receiverId: mongoose.Types.ObjectId(data.applicantId),
                    category: "applicant",
                  },
                },
                {
                  $group: {
                    _id: {},
                    average: { $avg: "$rating" },
                  },
                },
              ])
                .then((result) => {
                  // update the user's rating
                  if (result === null) {
                    res.status(400).json({
                      message: "Error while calculating rating",
                    });
                    return;
                  }
                  const avg = result[0].average;
                  JobApplicant.findOneAndUpdate(
                    {
                      userId: data.applicantId,
                    },
                    {
                      $set: {
                        rating: avg,
                      },
                    }
                  )
                    .then((applicant) => {
                      if (applicant === null) {
                        res.status(400).json({
                          message:
                            "Error while updating applicant's average rating",
                        });
                        return;
                      }
                      res.json({
                        message: "Rating updated successfully",
                      });
                    })
                    .catch((err) => {
                      res.status(400).json(err);
                    });
                })
                .catch((err) => {
                  res.status(400).json(err);
                });
            })
            .catch((err) => {
              res.status(400).json(err);
            });
        }
      })
      .catch((err) => {
        res.status(400).json(err);
      });
  } else {
    // applicant can rate job
    Rating.findOne({
      senderId: user._id,
      receiverId: data.jobId,
      category: "job",
    })
      .then((rating) => {
        console.log(user._id);
        console.log(data.jobId);
        console.log(rating);
        if (rating === null) {
          console.log(rating);
          Application.countDocuments({
            userId: user._id,
            jobId: data.jobId,
            status: {
              $in: ["accepted", "finished"],
            },
          })
            .then((acceptedApplicant) => {
              if (acceptedApplicant > 0) {
                // add a new rating

                rating = new Rating({
                  category: "job",
                  receiverId: data.jobId,
                  senderId: user._id,
                  rating: data.rating,
                });

                rating
                  .save()
                  .then(() => {
                    // get the average of ratings
                    Rating.aggregate([
                      {
                        $match: {
                          receiverId: mongoose.Types.ObjectId(data.jobId),
                          category: "job",
                        },
                      },
                      {
                        $group: {
                          _id: {},
                          average: { $avg: "$rating" },
                        },
                      },
                    ])
                      .then((result) => {
                        if (result === null) {
                          res.status(400).json({
                            message: "Error while calculating rating",
                          });
                          return;
                        }
                        const avg = result[0].average;
                        Job.findOneAndUpdate(
                          {
                            _id: data.jobId,
                          },
                          {
                            $set: {
                              rating: avg,
                            },
                          }
                        )
                          .then((foundJob) => {
                            if (foundJob === null) {
                              res.status(400).json({
                                message:
                                  "Error while updating job's average rating",
                              });
                              return;
                            }
                            res.json({
                              message: "Rating added successfully",
                            });
                          })
                          .catch((err) => {
                            res.status(400).json(err);
                          });
                      })
                      .catch((err) => {
                        res.status(400).json(err);
                      });
                  })
                  .catch((err) => {
                    res.status(400).json(err);
                  });
              } else {
                // you cannot rate
                res.status(400).json({
                  message:
                    "You haven't worked for this job. Hence you cannot give a rating.",
                });
              }
            })
            .catch((err) => {
              res.status(400).json(err);
            });
        } else {
          // update the rating
          rating.rating = data.rating;
          rating
            .save()
            .then(() => {
              // get the average of ratings
              Rating.aggregate([
                {
                  $match: {
                    receiverId: mongoose.Types.ObjectId(data.jobId),
                    category: "job",
                  },
                },
                {
                  $group: {
                    _id: {},
                    average: { $avg: "$rating" },
                  },
                },
              ])
                .then((result) => {
                  if (result === null) {
                    res.status(400).json({
                      message: "Error while calculating rating",
                    });
                    return;
                  }
                  const avg = result[0].average;
                  console.log(avg);

                  Job.findOneAndUpdate(
                    {
                      _id: data.jobId,
                    },
                    {
                      $set: {
                        rating: avg,
                      },
                    }
                  )
                    .then((foundJob) => {
                      if (foundJob === null) {
                        res.status(400).json({
                          message: "Error while updating job's average rating",
                        });
                        return;
                      }
                      res.json({
                        message: "Rating added successfully",
                      });
                    })
                    .catch((err) => {
                      res.status(400).json(err);
                    });
                })
                .catch((err) => {
                  res.status(400).json(err);
                });
            })
            .catch((err) => {
              res.status(400).json(err);
            });
        }
      })
      .catch((err) => {
        res.status(400).json(err);
      });
  }
});

// get personal rating
router.get("/rating", jwtAuth, (req, res) => {
  const user = req.user;
  Rating.findOne({
    senderId: user._id,
    receiverId: req.query.id,
    category: user.type === "recruiter" ? "applicant" : "job",
  }).then((rating) => {
    if (rating === null) {
      res.json({
        rating: -1,
      });
      return;
    }
    res.json({
      rating: rating.rating,
    });
  });
});

// routes/applicants.js
router.put("/applicants", jwtAuth, async (req, res) => {
  try {
    const userId = req.user._id;

    const updatedApplicant = await JobApplicant.findOneAndUpdate(
      { userId },
      req.body,
      { new: true }
    );

    res.json({ message: "Applicant updated", data: updatedApplicant });
  } catch (err) {
    res.status(500).json({ message: "Error updating applicant" });
  }
});

router.get("/notifications", jwtAuth, async (req, res) => {
  try {
    const notifications = await Notification.find({ userId: req.user._id })
      .sort({ createdAt: -1 })
      .limit(20);
    res.json(notifications);
  } catch (err) {
    res.status(500).json({ message: "Error loading notifications", error: err.message });
  }
});

router.put("/notifications/read", jwtAuth, async (req, res) => {
  try {
    await Notification.updateMany({ userId: req.user._id, read: false }, { $set: { read: true } });
    res.json({ message: "Notifications marked as read" });
  } catch (err) {
    res.status(500).json({ message: "Error updating notifications", error: err.message });
  }
});

module.exports = router;
