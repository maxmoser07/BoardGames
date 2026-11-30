import React, { useEffect, useState } from 'react';
import { useAuth } from '../context/AuthContext';
import axios from 'axios';

const API_BASE = import.meta.env.VITE_API_BASE_URL || 'http://localhost:4000';

export default function DashboardPage() {
  const { user, logout, loading, refetchUser } = useAuth();
  const [players, setPlayers] = useState([]);
  const [selectedOpponent, setSelectedOpponent] = useState('');
  const [matchResult, setMatchResult] = useState(null);
  const [matchmaking, setMatchmaking] = useState(false);
  const [matchError, setMatchError] = useState('');

  useEffect(() => {
    if (!user) return;
    const fetchPlayers = async () => {
      try {
        const res = await axios.get(`${API_BASE}/api/players`);
        setPlayers(res.data.players || []);
      } catch (err) {
        console.error('Failed to fetch players', err);
      }
    };
    fetchPlayers();
    const interval = setInterval(fetchPlayers, 5000);
    return () => clearInterval(interval);
  }, [user]);

  const playMatch = async (result) => {
    if (!user || !selectedOpponent) return;
    setMatchmaking(true);
    setMatchError('');
    try {
      const res = await axios.post(`${API_BASE}/api/matches`, {
        opponentId: selectedOpponent,
        result,
      });
      setMatchResult(res.data);
      refetchUser();
      // Refresh players list to show updated ratings
      const playersRes = await axios.get(`${API_BASE}/api/players`);
      setPlayers(playersRes.data.players || []);
    } catch (err) {
      setMatchError(err.response?.data?.error || 'Match failed to record.');
    } finally {
      setMatchmaking(false);
    }
  };

  if (loading) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-gray-100">
        <p className="text-gray-600 font-medium">Loading session...</p>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-gray-100">
      <nav className="bg-white shadow">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8">
          <div className="flex justify-between h-16">
            <div className="flex items-center">
              <h1 className="text-xl font-bold text-gray-800">BoardGames Dashboard</h1>
            </div>
            <div className="flex items-center space-x-4">
              <span className="text-sm text-gray-700">
                {user?.username || user?.email}
              </span>
              <button
                onClick={logout}
                className="inline-flex items-center px-3 py-2 border border-transparent text-sm leading-4 font-medium rounded-md text-white bg-red-600 hover:bg-red-700 focus:outline-none transition-colors"
              >
                Sign Out
              </button>
            </div>
          </div>
        </div>
      </nav>

      <main className="max-w-7xl mx-auto py-6 sm:px-6 lg:px-8">
        <div className="px-4 py-6 sm:px-0 grid gap-6 lg:grid-cols-3">
          <div className="border-4 border-dashed border-gray-200 rounded-lg h-96 p-6 flex flex-col justify-center items-center bg-white shadow lg:col-span-1">
            {user?.avatar_url && (
              <img
                src={user.avatar_url}
                alt="Profile Avatar"
                className="w-24 h-24 rounded-full mb-4 shadow"
              />
            )}
            <h2 className="text-2xl font-semibold text-gray-800 mb-2">
              Welcome back, {user?.username || user?.name || 'User'}!
            </h2>
            <p className="text-gray-600 mb-4">You are authenticated via a secure BFF session.</p>
            <div className="bg-gray-50 p-4 rounded border text-left text-xs font-mono text-gray-700 w-full max-w-md space-y-1">
              <p><strong>Username:</strong> {user?.username || '—'}</p>
              <p><strong>Email:</strong> {user?.email}</p>
              <p><strong>Rating:</strong> {user?.rating ?? 1200}</p>
              <p><strong>Email Verified:</strong> {user?.email_verified ? 'Yes' : 'No'}</p>
            </div>
          </div>

          <div className="lg:col-span-2 space-y-6">
            <div className="bg-white shadow rounded-lg p-6">
              <h3 className="text-lg font-semibold text-gray-800 mb-4">
                Dynamic Elo Rating & Matchmaking
              </h3>
              <p className="text-sm text-gray-600 mb-4">
                Pick an opponent from the live leaderboard and record a match outcome.
                Ratings update instantly using the standard Elo formula (K = 32).
              </p>

              <div className="mb-4">
                <label htmlFor="opponent" className="block text-sm font-medium text-gray-700 mb-1">
                  Select opponent
                </label>
                <select
                  id="opponent"
                  className="w-full px-3 py-2 border border-gray-300 rounded-md text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500"
                  value={selectedOpponent}
                  onChange={(e) => setSelectedOpponent(e.target.value)}
                >
                  <option value="">Choose a player…</option>
                  {players
                    .filter((p) => p.id !== user?.id)
                    .map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.username} ({p.rating})
                      </option>
                    ))}
                </select>
              </div>

              <div className="grid grid-cols-3 gap-3">
                <button
                  onClick={() => playMatch('win')}
                  disabled={!selectedOpponent || matchmaking}
                  className="px-4 py-2 rounded-md text-sm font-medium text-white bg-green-600 hover:bg-green-700 disabled:opacity-50 transition-colors"
                >
                  I won
                </button>
                <button
                  onClick={() => playMatch('draw')}
                  disabled={!selectedOpponent || matchmaking}
                  className="px-4 py-2 rounded-md text-sm font-medium text-white bg-yellow-500 hover:bg-yellow-600 disabled:opacity-50 transition-colors"
                >
                  Draw
                </button>
                <button
                  onClick={() => playMatch('loss')}
                  disabled={!selectedOpponent || matchmaking}
                  className="px-4 py-2 rounded-md text-sm font-medium text-white bg-red-600 hover:bg-red-700 disabled:opacity-50 transition-colors"
                >
                  I lost
                </button>
              </div>

              {matchmaking && (
                <p className="mt-3 text-xs text-gray-500">Recording match…</p>
              )}

              {matchError && (
                <div className="mt-3 bg-red-50 border-l-4 border-red-400 p-3 text-sm text-red-700">
                  {matchError}
                </div>
              )}

              {matchResult && (
                <div className="mt-4 bg-indigo-50 border-l-4 border-indigo-500 p-4 text-sm text-indigo-800 rounded">
                  <p className="font-medium">Match recorded.</p>
                  <p>
                    {matchResult.player1.username}: {matchResult.player1.oldRating} →{' '}
                    {matchResult.player1.newRating} ({matchResult.player1.delta >= 0 ? '+' : ''}{matchResult.player1.delta})
                  </p>
                  <p>
                    {matchResult.player2.username}: {matchResult.player2.oldRating} →{' '}
                    {matchResult.player2.newRating} ({matchResult.player2.delta >= 0 ? '+' : ''}{matchResult.player2.delta})
                  </p>
                </div>
              )}
            </div>

            <div className="bg-white shadow rounded-lg p-6">
              <h3 className="text-lg font-semibold text-gray-800 mb-4">Live Leaderboard</h3>
              <div className="overflow-x-auto">
                <table className="min-w-full text-sm">
                  <thead>
                    <tr className="text-left border-b">
                      <th className="py-2 px-2">#</th>
                      <th className="py-2 px-2">Player</th>
                      <th className="py-2 px-2">Rating</th>
                    </tr>
                  </thead>
                  <tbody>
                    {players.map((p, i) => (
                      <tr key={p.id} className="border-b last:border-0 hover:bg-gray-50">
                        <td className="py-2 px-2 text-gray-500">{i + 1}</td>
                        <td className="py-2 px-2">
                          {p.username}
                          {p.id === user?.id && <span className="ml-2 text-xs text-indigo-600">(you)</span>}
                        </td>
                        <td className="py-2 px-2 font-medium">{p.rating}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        </div>
      </main>
    </div>
  );
}
