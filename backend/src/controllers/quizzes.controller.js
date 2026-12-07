const { query, withTransaction } = require('../config/db');
const { parseQuizDocx } = require('../utils/docxQuizParser');
const { generateQuizTemplate } = require('../utils/docxTemplateGenerator');
const { uploadBuffer, deleteBlob } = require('../utils/blob');
const { isAllowedImageUrl, detectImageType } = require('../utils/images');

/**
 * List quizzes. Teachers see the ones they created (optionally filtered to
 * one class); students see published quizzes for their own class, each
 * annotated with their own attempt count/best score so the list can show
 * "Not started" / "In progress" / "Completed" without a second request.
 */
async function listQuizzes(req, res) {
  if (req.user.role !== 'student') {
    const isAdmin = req.user.role === 'admin';
    const params = [];
    const conditions = [];
    if (!isAdmin) {
      params.push(req.user.id);
      conditions.push(`q.teacher_id = $${params.length}`);
    }
    if (req.query.class_id) {
      params.push(req.query.class_id);
      conditions.push(`q.class_id = $${params.length}`);
    }
    const where = conditions.length ? `where ${conditions.join(' and ')}` : '';
    const rows = await query(
      `select q.*, c.name as class_name,
              (select count(*) from quiz_questions where quiz_id = q.id) as question_count,
              (select count(distinct student_id) from quiz_attempts where quiz_id = q.id) as attempted_count,
              (select count(*) from quiz_attempts qa
                 join quiz_answers qan on qan.attempt_id = qa.id
                 join quiz_questions qq on qq.id = qan.question_id
                 where qa.quiz_id = q.id and qq.question_type = 'short_answer' and qan.is_correct is null) as pending_grading
       from quizzes q
       join classes c on c.id = q.class_id
       ${where}
       order by q.created_at desc`,
      params
    );
    return res.json({ quizzes: rows });
  }

  // student
  const rows = await query(
    `select q.*, c.name as class_name,
            (select count(*) from quiz_questions where quiz_id = q.id) as question_count,
            (select count(*) from quiz_attempts where quiz_id = q.id and student_id = $2) as attempts_used,
            (select max(score) from quiz_attempts where quiz_id = q.id and student_id = $2) as best_score,
            (select max_score from quiz_attempts where quiz_id = q.id and student_id = $2 order by score desc nulls last limit 1) as max_score
     from quizzes q
     join classes c on c.id = q.class_id
     where q.class_id = $1 and q.status = 'published'
     order by q.created_at desc`,
    [req.user.class_id, req.user.id]
  );
  res.json({ quizzes: rows });
}

async function getQuiz(req, res) {
  const quizRows = await query(
    `select q.*, c.name as class_name from quizzes q join classes c on c.id = q.class_id where q.id = $1`,
    [req.params.id]
  );
  const quiz = quizRows[0];
  if (!quiz) return res.status(404).json({ error: 'Quiz not found' });

  if (req.user.role !== 'student') {
    if (req.user.role !== 'admin' && quiz.teacher_id !== req.user.id) {
      return res.status(403).json({ error: 'You can only view quizzes you created' });
    }
    const questions = await query(
      'select * from quiz_questions where quiz_id = $1 order by order_index asc',
      [req.params.id]
    );
    const attemptCount = await query('select count(*)::int as n from quiz_attempts where quiz_id = $1', [req.params.id]);
    return res.json({ quiz, questions, has_attempts: attemptCount[0].n > 0 });
  }

  // student: must be their class, must be published
  if (quiz.class_id !== req.user.class_id || quiz.status !== 'published') {
    return res.status(403).json({ error: 'This quiz is not available to you' });
  }
  const questions = await query(
    'select id, quiz_id, order_index, question_text, question_type, options, points, image_url from quiz_questions where quiz_id = $1 order by order_index asc',
    [req.params.id]
  );
  const attempts = await query(
    'select * from quiz_attempts where quiz_id = $1 and student_id = $2 order by attempt_number desc',
    [req.params.id, req.user.id]
  );
  const limitMs = quiz.time_limit_minutes ? quiz.time_limit_minutes * 60000 : 0;
  const clockRunning = Boolean(quiz.shared_timer && limitMs && quiz.timer_started_at);
  res.json({
    quiz,
    questions,
    attempts,
    // Lets the student see, before starting, that a shared clock is already running (or has ended).
    timer: {
      shared: Boolean(quiz.shared_timer && limitMs),
      running: clockRunning,
      remaining_ms: clockRunning ? new Date(quiz.timer_started_at).getTime() + limitMs - Date.now() : null,
    },
  });
}

function validateQuestions(questions) {
  if (!Array.isArray(questions) || questions.length === 0) {
    return 'At least one question is required';
  }
  for (const q of questions) {
    if (!q.question_text || !q.question_text.trim()) return 'Every question needs question text';
    if (!['multiple_choice', 'true_false', 'short_answer'].includes(q.question_type)) {
      return `Unrecognized question type: ${q.question_type}`;
    }
    if (q.image_url && !isAllowedImageUrl(q.image_url)) return 'A question picture has an invalid address. Remove it and upload the picture again.';
    if (q.question_type === 'multiple_choice') {
      if (!Array.isArray(q.options) || q.options.length < 2) return 'Multiple choice questions need at least 2 options';
      if (!q.correct_answer || !q.options.includes(q.correct_answer)) {
        return 'Multiple choice questions need a correct_answer matching one of the options';
      }
    }
    if (q.question_type === 'true_false' && !['True', 'False'].includes(q.correct_answer)) {
      return 'True/False questions need correct_answer of "True" or "False"';
    }
  }
  return null;
}

/** Reads and checks the exam-security options. Empty means "off". */
function readSecurity(body) {
  const toInt = (v) => (v === undefined || v === null || v === '' ? null : Number(v));
  const seconds = toInt(body.seconds_per_question);
  const maxLosses = toInt(body.max_focus_losses);
  if (seconds !== null && (!Number.isInteger(seconds) || seconds < 5 || seconds > 600)) {
    return { error: 'Seconds per question must be a whole number from 5 to 600.' };
  }
  if (maxLosses !== null && (!Number.isInteger(maxLosses) || maxLosses < 1 || maxLosses > 20)) {
    return { error: 'The number of times a student may leave the page must be from 1 to 20.' };
  }
  return { seconds, maxLosses };
}

async function createQuiz(req, res) {
  const { title, description, class_id, time_limit_minutes, available_from, available_until, max_attempts, shuffle_questions, allow_copy, shared_timer, status, questions } = req.body;

  if (shared_timer && !(Number(time_limit_minutes) > 0)) {
    return res.status(400).json({ error: 'Set a time limit before sharing one clock between students.' });
  }
  const security = readSecurity(req.body);
  if (security.error) return res.status(400).json({ error: security.error });
  if (!title || !title.trim()) return res.status(400).json({ error: 'Title is required' });
  if (!class_id) return res.status(400).json({ error: 'class_id is required' });

  const questionError = validateQuestions(questions);
  if (questionError) return res.status(400).json({ error: questionError });

  if (max_attempts !== undefined && max_attempts !== null && (!Number.isInteger(max_attempts) || max_attempts < 1)) {
    return res.status(400).json({ error: 'max_attempts must be a positive whole number, or left blank for unlimited' });
  }

  try {
    const result = await withTransaction(async (client) => {
      const quizRows = await client.query(
        `insert into quizzes (title, description, class_id, teacher_id, time_limit_minutes, available_from, available_until, max_attempts, shuffle_questions, allow_copy, shared_timer, seconds_per_question, lock_navigation, max_focus_losses, require_seb, watermark, status)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)
         returning *`,
        [
          title.trim(),
          description || null,
          class_id,
          req.user.id,
          time_limit_minutes || null,
          available_from || null,
          available_until || null,
          max_attempts || null,
          Boolean(shuffle_questions),
          Boolean(allow_copy),
          Boolean(shared_timer),
          security.seconds,
          Boolean(req.body.lock_navigation),
          security.maxLosses,
          Boolean(req.body.require_seb),
          Boolean(req.body.watermark),
          status === 'published' ? 'published' : 'draft',
        ]
      );
      const quiz = quizRows.rows[0];

      for (let i = 0; i < questions.length; i++) {
        const q = questions[i];
        await client.query(
          `insert into quiz_questions (quiz_id, order_index, question_text, question_type, options, correct_answer, points, image_url)
           values ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [
            quiz.id,
            i,
            q.question_text.trim(),
            q.question_type,
            q.question_type === 'short_answer' ? null : JSON.stringify(q.options),
            q.correct_answer || null,
            q.points || 1,
            q.image_url || null,
          ]
        );
      }

      return quiz;
    });

    res.status(201).json({ quiz: result });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
}

async function updateQuiz(req, res) {
  const existingRows = await query('select * from quizzes where id = $1', [req.params.id]);
  const existing = existingRows[0];
  if (!existing) return res.status(404).json({ error: 'Quiz not found' });
  if (req.user.role !== 'admin' && existing.teacher_id !== req.user.id) {
    return res.status(403).json({ error: 'You can only edit quizzes you created' });
  }

  const { title, description, time_limit_minutes, available_from, available_until, max_attempts, shuffle_questions, allow_copy, shared_timer, status, questions } = req.body;

  const security = readSecurity(req.body);
  if (security.error) return res.status(400).json({ error: security.error });

  const effectiveLimit = time_limit_minutes !== undefined ? time_limit_minutes : existing.time_limit_minutes;
  const effectiveShared = shared_timer !== undefined ? Boolean(shared_timer) : existing.shared_timer;
  if (effectiveShared && !(Number(effectiveLimit) > 0)) {
    return res.status(400).json({ error: 'Set a time limit before sharing one clock between students.' });
  }

  const attemptRows = await query('select count(*) as count from quiz_attempts where quiz_id = $1', [req.params.id]);
  const hasAttempts = Number(attemptRows[0].count) > 0;

  if (questions !== undefined && hasAttempts) {
    return res.status(400).json({
      error: 'This quiz already has student attempts, so its questions can\'t be changed. You can still update the title, dates, and status.',
    });
  }

  if (max_attempts !== undefined && max_attempts !== null && (!Number.isInteger(max_attempts) || max_attempts < 1)) {
    return res.status(400).json({ error: 'max_attempts must be a positive whole number, or left blank for unlimited' });
  }

  const update = {};
  if (title !== undefined) update.title = title.trim();
  if (description !== undefined) update.description = description;
  if (time_limit_minutes !== undefined) update.time_limit_minutes = time_limit_minutes || null;
  if (available_from !== undefined) update.available_from = available_from || null;
  if (available_until !== undefined) update.available_until = available_until || null;
  if (max_attempts !== undefined) update.max_attempts = max_attempts || null;
  if (shuffle_questions !== undefined) update.shuffle_questions = Boolean(shuffle_questions);
  if (allow_copy !== undefined) update.allow_copy = Boolean(allow_copy);
  if (shared_timer !== undefined) update.shared_timer = Boolean(shared_timer);
  if (req.body.seconds_per_question !== undefined) update.seconds_per_question = security.seconds;
  if (req.body.lock_navigation !== undefined) update.lock_navigation = Boolean(req.body.lock_navigation);
  if (req.body.max_focus_losses !== undefined) update.max_focus_losses = security.maxLosses;
  if (req.body.require_seb !== undefined) update.require_seb = Boolean(req.body.require_seb);
  if (req.body.watermark !== undefined) update.watermark = Boolean(req.body.watermark);
  // Changing the time limit or switching the shared clock on or off starts the clock afresh.
  if ((shared_timer !== undefined && Boolean(shared_timer) !== existing.shared_timer) ||
      (time_limit_minutes !== undefined && (time_limit_minutes || null) !== existing.time_limit_minutes)) {
    update.timer_started_at = null;
  }
  if (status !== undefined) update.status = status === 'published' ? 'published' : 'draft';

  let oldImages = [];
  try {
    const result = await withTransaction(async (client) => {
      let quiz = existing;
      const fields = Object.keys(update);
      if (fields.length > 0) {
        const setClause = fields.map((f, i) => `${f} = $${i + 1}`).join(', ');
        const values = fields.map((f) => update[f]);
        values.push(req.params.id);
        const rows = await client.query(`update quizzes set ${setClause} where id = $${values.length} returning *`, values);
        quiz = rows.rows[0];
      }

      if (questions !== undefined && !hasAttempts) {
        const questionError = validateQuestions(questions);
        if (questionError) throw new Error(questionError);

        const old = await client.query('select image_url from quiz_questions where quiz_id = $1 and image_url is not null', [req.params.id]);
        oldImages = old.rows.map((r) => r.image_url);
        await client.query('delete from quiz_questions where quiz_id = $1', [req.params.id]);
        for (let i = 0; i < questions.length; i++) {
          const q = questions[i];
          await client.query(
            `insert into quiz_questions (quiz_id, order_index, question_text, question_type, options, correct_answer, points, image_url)
             values ($1, $2, $3, $4, $5, $6, $7, $8)`,
            [
              req.params.id,
              i,
              q.question_text.trim(),
              q.question_type,
              q.question_type === 'short_answer' ? null : JSON.stringify(q.options),
              q.correct_answer || null,
              q.points || 1,
              q.image_url || null,
            ]
          );
        }
      }

      return quiz;
    });

    if (questions !== undefined && oldImages.length) {
      const keep = new Set(questions.map((q) => q.image_url).filter(Boolean));
      await Promise.all(oldImages.filter((u) => !keep.has(u)).map(deleteBlob));
    }
    res.json({ quiz: result });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
}

async function deleteQuiz(req, res) {
  const rows = await query('select teacher_id from quizzes where id = $1', [req.params.id]);
  if (!rows[0]) return res.status(404).json({ error: 'Quiz not found' });
  if (req.user.role !== 'admin' && rows[0].teacher_id !== req.user.id) {
    return res.status(403).json({ error: 'You can only delete quizzes you created' });
  }
  const pictures = await query('select image_url from quiz_questions where quiz_id = $1 and image_url is not null', [req.params.id]);
  await query('delete from quizzes where id = $1', [req.params.id]);
  await Promise.all(pictures.map((r) => deleteBlob(r.image_url)));
  res.json({ success: true });
}

/**
 * Parses an uploaded .docx into a question list for the teacher to review
 * and edit before saving - this does NOT touch the database. The teacher
 * still calls createQuiz/updateQuiz with the (possibly edited) result.
 */
async function parseDocx(req, res) {
  if (!req.file) return res.status(400).json({ error: 'No file uploaded' });

  const name = req.file.originalname.toLowerCase();
  if (!name.endsWith('.docx')) {
    return res.status(400).json({ error: 'Please upload a .docx file (Word document)' });
  }

  let parsed;
  try {
    parsed = await parseQuizDocx(req.file.buffer);
  } catch (error) {
    return res.status(400).json({ error: `Could not read that document: ${error.message}` });
  }

  // Pictures found in the document are stored so the teacher can see and edit them with the questions.
  const warnings = [...parsed.warnings];
  const questions = [];
  for (const q of parsed.questions) {
    const { image, ...rest } = q;
    if (image) {
      try {
        const uploaded = await uploadBuffer(image.buffer, `question-picture.${image.extension}`, 'quiz-images');
        rest.image_url = uploaded.url;
      } catch (err) {
        console.error('[quiz] picture upload failed', err.message);
        warnings.push({ reason: `"${q.question_text.slice(0, 40)}": the picture could not be stored, so it was left out.` });
      }
    }
    questions.push(rest);
  }
  res.json({ questions, skipped: parsed.skipped, warnings });
}

/** Starts the shared quiz clock afresh, for a new sitting. */
async function resetTimer(req, res) {
  const rows = await query('select teacher_id from quizzes where id = $1', [req.params.id]);
  if (!rows[0]) return res.status(404).json({ error: 'Quiz not found' });
  if (req.user.role !== 'admin' && rows[0].teacher_id !== req.user.id) {
    return res.status(403).json({ error: 'You can only reset the clock on quizzes you created' });
  }
  await query('update quizzes set timer_started_at = null where id = $1', [req.params.id]);
  res.json({ success: true });
}

/** Stores one picture for a question and returns its address. Body: multipart, field "image". */
async function uploadImage(req, res) {
  if (!req.file) return res.status(400).json({ error: 'No picture was uploaded' });
  const type = detectImageType(req.file.buffer);
  if (!type) return res.status(400).json({ error: 'Please choose a PNG or JPEG picture' });
  if (req.file.buffer.length > 4 * 1024 * 1024) return res.status(400).json({ error: 'That picture is larger than 4 MB' });
  const uploaded = await uploadBuffer(req.file.buffer, `question-picture.${type}`, 'quiz-images');
  res.status(201).json({ url: uploaded.url });
}

async function downloadTemplate(req, res) {
  const buffer = await generateQuizTemplate();
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
  res.setHeader('Content-Disposition', 'attachment; filename="moma-lms-quiz-template.docx"');
  res.send(Buffer.from(buffer));
}

module.exports = { listQuizzes, getQuiz, createQuiz, updateQuiz, deleteQuiz, resetTimer, parseDocx, uploadImage, downloadTemplate };
