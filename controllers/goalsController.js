const pool = require('../config/database');

exports.saveUserGoals = async (req, res) => {
  try {
    const userId = req.user.id;
    const { goals } = req.body;

    if (!Array.isArray(goals) || goals.length === 0) {
      return res.status(400).json({ error: 'Goals array is required' });
    }

    // Clear existing goals and insert new ones
    await pool.query('DELETE FROM user_goals WHERE user_id = $1', [userId]);

    for (const goal of goals) {
      if (!goal.id || !goal.name) continue;
      await pool.query(
        `INSERT INTO user_goals (user_id, goal_id, goal_name)
         VALUES ($1, $2, $3)
         ON CONFLICT (user_id, goal_id) DO UPDATE SET goal_name = $3`,
        [userId, goal.id, goal.name]
      );
    }

    res.json({ message: 'Goals saved successfully', count: goals.length });
  } catch (err) {
    console.error('Failed to save user goals:', err);
    res.status(500).json({ error: 'Failed to save goals' });
  }
};
