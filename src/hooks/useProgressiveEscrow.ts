"use client";

// === IMPORTS UNTUK INTEGRASI SUI BLOCKCHAIN ===
// Hook untuk menandatangani dan mengeksekusi transaksi di SUI
import { useSignAndExecuteTransaction, useSuiClient } from "@mysten/dapp-kit";
// Class Transaction untuk membangun transaksi SUI
import { Transaction } from "@mysten/sui/transactions";
// Konfigurasi smart contract (Package ID, Module Name, dll)
import { CONTRACT_CONFIG, ARBITER_ADDRESS } from "../config/constants";
import { useState, useRef, useCallback, useEffect } from "react";

// === INTERFACE UNTUK DATA JOB ===
// Interface ini mendefinisikan struktur data job yang akan dikirim ke smart contract
// Ngikutin dari apa ynag jadi formal parameternya fungsi postJob
export interface JobData {
  title: string;
  description: string;
  requirements: string;
  deadline: string;
  freelancerAddress: string; // Alamat wallet freelancer di SUI blockchain
  milestones: number;
  payment: number; // Dalam satuan SUI
}

// === SISTEM REFRESH GLOBAL ===
// Mechanism untuk trigger refresh di semua component setelah transaksi blockchain berhasil
type RefreshCallback = () => void;
const refreshCallbacks = new Set<RefreshCallback>();

// Trigger semua callback refresh yang terdaftar
export const triggerGlobalRefresh = () => {
  refreshCallbacks.forEach((callback) => callback());
};

// Hook untuk mendaftarkan callback refresh
export const useJobRefresh = (callback: RefreshCallback) => {
  useEffect(() => {
    refreshCallbacks.add(callback);
    return () => {
      refreshCallbacks.delete(callback);
    };
  }, [callback]);
};

export const useProgressiveEscrow = () => {
  // === HOOKS UNTUK INTERAKSI DENGAN SUI BLOCKCHAIN ===
  // Hook untuk menandatangani dan eksekusi transaksi ke blockchain
  const { mutateAsync: signAndExecuteAsync } = useSignAndExecuteTransaction();
  // Client untuk query data dari SUI blockchain
  const suiClient = useSuiClient();
  const [isLoading, setIsLoading] = useState(false);

  // === CACHE MANAGEMENT ===
  // Cache untuk menyimpan data jobs agar tidak perlu query blockchain terlalu sering
  const jobsCache = useRef<{
    data: any[] | null;
    timestamp: number;
    isLoading: boolean;
  }>({
    data: null,
    timestamp: 0,
    isLoading: false,
  });

  // Cache untuk menyimpan aktivitas user berdasarkan address
  const userActivityCache = useRef<{
    [key: string]: { data: any; timestamp: number; isLoading: boolean };
  }>({});

  // Durasi cache 30 detik untuk responsive updates
  const CACHE_DURATION = 30 * 1000; // Reduced to 30 seconds for more responsive updates

  // === UTILITY FUNCTIONS ===

  // Fungsi untuk membersihkan semua cache
  const clearCache = useCallback(() => {
    jobsCache.current.data = null;
    jobsCache.current.timestamp = 0;
    Object.keys(userActivityCache.current).forEach((key) => {
      userActivityCache.current[key].data = null;
      userActivityCache.current[key].timestamp = 0;
    });
  }, []);

  // Callback yang dipanggil setelah transaksi blockchain berhasil
  // Membersihkan cache dan trigger refresh global
  const onTransactionSuccess = useCallback(() => {
    clearCache();
    setTimeout(() => {
      triggerGlobalRefresh();
    }, 1000);
  }, [clearCache]);

  // Fungsi untuk retry API call dengan exponential backoff
  // Berguna untuk mengatasi network issues saat query blockchain
  const safeApiCall = async (
    apiCall: () => Promise<any>,
    retries = 3
  ): Promise<any> => {
    for (let i = 0; i < retries; i++) {
      try {
        const result = await apiCall();
        return result;
      } catch (error: any) {
        if (i === retries - 1 || !error.message?.includes("CORS")) {
          throw error;
        }

        await new Promise((resolve) => setTimeout(resolve, 1000 * (i + 1)));
      }
    }
  };

  // Fungsi untuk convert vector<u8> dari Move ke string JavaScript
  // Smart contract Move menyimpan string sebagai vector<u8>
  const vectorU8ToString = (vectorU8: any): string => {
    if (!vectorU8 || !Array.isArray(vectorU8)) {
      return "";
    }
    try {
      return String.fromCharCode(...vectorU8);
    } catch (error) {
      return "";
    }
  };

  // Fungsi untuk parse metadata job dari bytes menjadi object JavaScript
  // Data dari smart contract di-decode dari vector<u8> ke JSON
  const parseJobMetadata = (descriptionBytes: any): any => {
    try {
      const jsonString = vectorU8ToString(descriptionBytes);
      if (jsonString) {
        return JSON.parse(jsonString);
      }
      return {};
    } catch (error) {
      return { description: vectorU8ToString(descriptionBytes) };
    }
  };

  // === FUNGSI POST JOB ===
  // Fungsi untuk membuat job baru dan lock payment di smart contract
  const postJob = async (jobData: JobData) => {
    try {
      setIsLoading(true);

      // Validasi input sebelum kirim ke blockchain
      if (!jobData.title || !jobData.description || !jobData.payment) {
        throw new Error("Title, description, and payment are required");
      }

      if (!jobData.freelancerAddress) {
        throw new Error("Freelancer address is required");
      }

      // Validasi format alamat SUI (harus 0x + 64 hex chars)
      if (
        !jobData.freelancerAddress.startsWith("0x") ||
        jobData.freelancerAddress.length !== 66
      ) {
        throw new Error(
          "Invalid freelancer address format. Must be 66 characters starting with 0x"
        );
      }

      if (jobData.payment <= 0) {
        throw new Error("Payment must be greater than 0");
      }

      if (jobData.milestones <= 0) {
        throw new Error("Milestones must be greater than 0");
      }

      // Convert SUI ke MIST (1 SUI = 1,000,000,000 MIST)
      // Blockchain bekerja dengan integer, bukan float
      const paymentInMist = Math.floor(jobData.payment * 1_000_000_000);

      if (paymentInMist <= 0) {
        throw new Error("Payment amount is too small");
      }

      // Membuat transaction object SUI
      const tx = new Transaction();
      // Split coin dari gas untuk payment
      const [paymentCoin] = tx.splitCoins(tx.gas, [paymentInMist]);

      // Menyiapkan metadata job dalam format JSON
      const jobMetadata = {
        title: jobData.title,
        description: jobData.description,
        requirements: jobData.requirements,
        deadline: jobData.deadline,
      };

      // Memanggil fungsi post_job di smart contract Move
      // Format: PACKAGE_ID::MODULE_NAME::FUNCTION_NAME
      tx.moveCall({
        target: `${CONTRACT_CONFIG.PACKAGE_ID}::${CONTRACT_CONFIG.MODULE_NAME}::${CONTRACT_CONFIG.FUNCTIONS.POST_JOB}`,
        arguments: [
          tx.pure.address(jobData.freelancerAddress), // Alamat freelancer
          tx.pure.u64(jobData.milestones), // Total milestones (u64 di Move)
          tx.pure.string(JSON.stringify(jobMetadata)), // Metadata sebagai string JSON
          paymentCoin, // Coin object yang sudah di-split
        ],
      });

      // Eksekusi transaksi ke blockchain (trigger wallet untuk sign)
      const result = await signAndExecuteAsync({ transaction: tx });
      // Setelah sukses, refresh cache dan UI
      onTransactionSuccess();
      setIsLoading(false);
      return result;
    } catch (error) {
      setIsLoading(false);
      throw error;
    }
  };

  // === FUNGSI START WORK ===
  // Dipanggil oleh freelancer untuk memulai pekerjaan pada job
  const startWork = async (jobId: string) => {
    try {
      setIsLoading(true);

      // Membuat transaksi baru
      const tx = new Transaction();

      // Memanggil fungsi start_work di smart contract
      // Mengubah status job dari Created -> InProgress
      tx.moveCall({
        target: `${CONTRACT_CONFIG.PACKAGE_ID}::${CONTRACT_CONFIG.MODULE_NAME}::${CONTRACT_CONFIG.FUNCTIONS.START_WORK}`,
        arguments: [tx.object(jobId)], // Job object ID dari blockchain
      });

      // Eksekusi transaksi (freelancer perlu sign)
      const result = await signAndExecuteAsync({ transaction: tx });
      onTransactionSuccess();
      setIsLoading(false);
      return result;
    } catch (error) {
      setIsLoading(false);
      throw error;
    }
  };

  // === FUNGSI SUBMIT WORK ===
  // Dipanggil oleh freelancer untuk submit milestone yang sudah dikerjakan
  const submitWork = async (jobId: string, milestoneDescription: string) => {
    try {
      setIsLoading(true);

      // Validasi deskripsi milestone harus diisi
      if (!milestoneDescription || milestoneDescription.trim() === "") {
        throw new Error("Milestone description is required");
      }

      // Membuat transaksi baru
      const tx = new Transaction();

      // Memanggil fungsi submit_work di smart contract
      // Mengirim job ID dan deskripsi pekerjaan yang sudah diselesaikan
      tx.moveCall({
        target: `${CONTRACT_CONFIG.PACKAGE_ID}::${CONTRACT_CONFIG.MODULE_NAME}::${CONTRACT_CONFIG.FUNCTIONS.SUBMIT_WORK}`,
        arguments: [
          tx.object(jobId), // Job object ID
          tx.pure.string(milestoneDescription), // Deskripsi milestone yang di-submit
        ],
      });

      // Eksekusi transaksi (freelancer sign)
      const result = await signAndExecuteAsync({ transaction: tx });
      onTransactionSuccess();
      setIsLoading(false);
      return result;
    } catch (error) {
      setIsLoading(false);
      throw error;
    }
  };

  // === FUNGSI APPROVE MILESTONE ===
  // Dipanggil oleh client untuk approve milestone yang di-submit freelancer
  const approveMilestone = async (jobId: string) => {
    try {
      setIsLoading(true);

      // Membuat transaksi baru
      const tx = new Transaction();

      // Memanggil fungsi approve_milestone di smart contract
      // Akan mentransfer payment untuk milestone ini ke freelancer
      tx.moveCall({
        target: `${CONTRACT_CONFIG.PACKAGE_ID}::${CONTRACT_CONFIG.MODULE_NAME}::${CONTRACT_CONFIG.FUNCTIONS.APPROVE_MILESTONE}`,
        arguments: [tx.object(jobId)], // Job object ID
      });

      // Eksekusi transaksi (client sign)
      const result = await signAndExecuteAsync({ transaction: tx });
      onTransactionSuccess();
      setIsLoading(false);
      return result;
    } catch (error) {
      setIsLoading(false);
      throw error;
    }
  };

  // === FUNGSI REJECT MILESTONE ===
  // Dipanggil oleh client untuk reject milestone dengan alasan
  const rejectMilestone = async (jobId: string, reason: string) => {
    try {
      setIsLoading(true);

      // Validasi reason harus diisi
      if (!reason || reason.trim() === "") {
        throw new Error("Rejection reason is required");
      }

      // Membuat transaksi baru
      const tx = new Transaction();

      // Memanggil fungsi reject_milestone di smart contract
      tx.moveCall({
        target: `${CONTRACT_CONFIG.PACKAGE_ID}::${CONTRACT_CONFIG.MODULE_NAME}::${CONTRACT_CONFIG.FUNCTIONS.REJECT_MILESTONE}`,
        arguments: [
          tx.object(jobId), // Job object ID
          tx.pure.string(reason), // Alasan rejection
        ],
      });

      // Eksekusi transaksi (client sign)
      const result = await signAndExecuteAsync({ transaction: tx });
      onTransactionSuccess();
      setIsLoading(false);
      return result;
    } catch (error) {
      setIsLoading(false);
      throw error;
    }
  };

  // === FUNGSI RAISE DISPUTE ===
  // Dipanggil oleh freelancer atau client untuk mengajukan dispute ke arbiter
  const raiseDispute = async (jobId: string) => {
    try {
      setIsLoading(true);

      // Membuat transaksi baru
      const tx = new Transaction();

      // Memanggil fungsi raise_dispute di smart contract
      // Mengubah status job ke Disputed
      tx.moveCall({
        target: `${CONTRACT_CONFIG.PACKAGE_ID}::${CONTRACT_CONFIG.MODULE_NAME}::${CONTRACT_CONFIG.FUNCTIONS.RAISE_DISPUTE}`,
        arguments: [tx.object(jobId)], // Job object ID
      });

      // Eksekusi transaksi
      const result = await signAndExecuteAsync({ transaction: tx });
      onTransactionSuccess();
      setIsLoading(false);
      return result;
    } catch (error) {
      setIsLoading(false);
      throw error;
    }
  };

  // === FUNGSI ARBITER DECIDE ===
  // Dipanggil oleh arbiter untuk memutuskan dispute
  const arbiterDecide = async (jobId: string, clientWins: boolean) => {
    try {
      setIsLoading(true);

      // Membuat transaksi baru
      const tx = new Transaction();

      // Memanggil fungsi arbiter_decide di smart contract
      // clientWins = true -> payment kembali ke client
      // clientWins = false -> payment ke freelancer
      tx.moveCall({
        target: `${CONTRACT_CONFIG.PACKAGE_ID}::${CONTRACT_CONFIG.MODULE_NAME}::${CONTRACT_CONFIG.FUNCTIONS.ARBITER_DECIDE}`,
        arguments: [
          tx.object(jobId), // Job object ID
          tx.pure.bool(clientWins), // Keputusan arbiter (boolean)
        ],
      });

      // Eksekusi transaksi (arbiter sign)
      const result = await signAndExecuteAsync({ transaction: tx });
      onTransactionSuccess();
      setIsLoading(false);
      return result;
    } catch (error) {
      setIsLoading(false);
      throw error;
    }
  };

  // === FUNGSI CANCEL JOB ===
  // Dipanggil oleh client untuk membatalkan job dan refund payment
  const cancelJob = async (jobId: string, reason: string) => {
    try {
      setIsLoading(true);

      // Membuat transaksi baru
      const tx = new Transaction();

      // Memanggil fungsi cancel_job di smart contract
      tx.moveCall({
        target: `${CONTRACT_CONFIG.PACKAGE_ID}::${CONTRACT_CONFIG.MODULE_NAME}::${CONTRACT_CONFIG.FUNCTIONS.CANCEL_JOB}`,
        arguments: [tx.object(jobId), tx.pure.string(reason || "")],
      });

      // Eksekusi transaksi
      const result = await signAndExecuteAsync({ transaction: tx });
      onTransactionSuccess();
      setIsLoading(false);
      return result;
    } catch (error) {
      setIsLoading(false);
      throw error;
    }
  };

  // === FUNGSI GET JOB DETAILS ===
  // Query detail job dari blockchain berdasarkan job ID
  const getJobDetails = async (jobId: string) => {
    try {
      // Query object job dari blockchain menggunakan job ID
      const result = await suiClient.getObject({
        id: jobId,
        options: {
          showContent: true, // Tampilkan isi object (fields)
          showOwner: true, // Tampilkan owner object
          showType: true, // Tampilkan type object
        },
      });

      if (result.data && result.data.content) {
        // Extract fields dari object data
        const fields = (result.data.content as any).fields;

        // Parse metadata job dari vector<u8> ke JSON
        const jobMetadata = parseJobMetadata(fields.description);
        // Decode rejection reason dari vector<u8> ke string
        const decodedRejectionReason = vectorU8ToString(
          fields.rejection_reason
        );

        // Decode semua milestone reports dari vector<u8> ke string
        const milestoneReports = (fields.milestone_reports || []).map(
          (report: any) => vectorU8ToString(report)
        );

        // Query event JobCreated untuk mendapatkan timestamp creation
        const events = await suiClient.queryEvents({
          query: {
            MoveEventType: `${CONTRACT_CONFIG.PACKAGE_ID}::${CONTRACT_CONFIG.MODULE_NAME}::JobCreated`,
          },
          order: "descending",
          limit: 50,
        });

        // Cari event yang sesuai dengan job ID ini
        const creationEvent = events.data.find((event) => {
          const eventData = event.parsedJson as any;
          return eventData.job_id === jobId;
        });

        // Return data job yang sudah di-parse
        return {
          objectData: result.data,
          fields: {
            ...fields,
            title: jobMetadata.title || "Untitled Job",
            description: jobMetadata.description || "No description available",
            requirements: jobMetadata.requirements || "",
            deadline: jobMetadata.deadline || "",
            rejection_reason: decodedRejectionReason,
            milestone_reports: milestoneReports,
          },
          creationEvent: creationEvent?.parsedJson,
          createdAt: creationEvent?.timestampMs,
        };
      }

      return result.data;
    } catch (error) {
      throw error;
    }
  };

  // === FUNGSI GET ALL JOBS ===
  // Query semua job dari blockchain dengan caching mechanism
  const getAllJobs = useCallback(
    async (forceRefresh = false) => {
      try {
        const now = Date.now();
        const cache = jobsCache.current;

        // Cek apakah cache masih valid
        if (
          !forceRefresh &&
          cache.data &&
          now - cache.timestamp < CACHE_DURATION
        ) {
          return cache.data;
        }

        // Tunggu jika sedang loading
        if (cache.isLoading) {
          while (cache.isLoading) {
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
          return cache.data || [];
        }

        cache.isLoading = true;

        // Query semua event JobCreated dari blockchain
        const jobCreatedEvents = await safeApiCall(
          async () =>
            await suiClient.queryEvents({
              query: {
                MoveEventType: `${CONTRACT_CONFIG.PACKAGE_ID}::${CONTRACT_CONFIG.MODULE_NAME}::JobCreated`,
              },
              order: "descending",
              limit: 100,
            })
        );

        const jobs = [];

        // Loop semua event untuk mendapatkan detail job
        for (const event of jobCreatedEvents.data) {
          try {
            const eventData = event.parsedJson as any;

            let jobObject = null;
            // Query job object dari blockchain jika ada job_id
            if (eventData.job_id) {
              try {
                const objectResponse = await safeApiCall(
                  async () =>
                    await suiClient.getObject({
                      id: eventData.job_id,
                      options: {
                        showContent: true,
                        showType: true,
                        showOwner: true,
                      },
                    })
                );
                jobObject = objectResponse.data;
              } catch (objErr) {}
            }

            // Data dasar dari event
            let jobData: any = {
              id: eventData.job_id || event.id.txDigest,
              client: eventData.client,
              freelancer: eventData.freelancer,
              totalPayment: eventData.total_payment,
              totalMilestones: eventData.total_milestones,
              createdAt: event.timestampMs,
              txDigest: event.id.txDigest,
            };

            // Jika ada object, ambil detail lengkapnya
            if (jobObject && jobObject.content) {
              const fields = (jobObject.content as any).fields;

              // Parse metadata dari vector<u8> ke JSON
              const jobMetadata = parseJobMetadata(fields.description);

              // Decode milestone reports
              const milestoneReports = (fields.milestone_reports || []).map(
                (report: any) => vectorU8ToString(report)
              );

              // Gabungkan data event dengan data object
              jobData = {
                ...jobData,
                title: jobMetadata.title || "Untitled Job",
                description:
                  jobMetadata.description || "No description available",
                requirements: jobMetadata.requirements || "",
                deadline: jobMetadata.deadline || "",
                status: fields.status,
                completedMilestones: fields.completed_milestones,
                currentMilestone: fields.current_milestone,
                milestoneAmount: fields.milestone_amount,
                arbiter: fields.arbiter,
                freelancer: fields.freelancer || jobData.freelancer,
                client: fields.client || jobData.client,
                remainingAmount: fields.remaining_amount,
                disputedMilestone: fields.disputed_milestone,
                rejectionReason: vectorU8ToString(fields.rejection_reason),
                milestoneReports: milestoneReports,
              };
            }

            jobs.push(jobData);
          } catch (err) {}
        }

        // Simpan ke cache
        jobsCache.current.data = jobs;
        jobsCache.current.timestamp = now;
        jobsCache.current.isLoading = false;

        return jobs;
      } catch (error) {
        jobsCache.current.isLoading = false;
        throw error;
      }
    },
    [suiClient]
  );

  // === FUNGSI GET USER ACTIVITY ===
  // Query aktivitas user (jobs as client, jobs as freelancer, earnings, dll)
  const getUserActivity = useCallback(
    async (userAddress: string, forceRefresh = false) => {
      try {
        const now = Date.now();
        const cache = userActivityCache.current[userAddress];

        // Cek apakah cache masih valid
        if (!forceRefresh && cache && now - cache.timestamp < CACHE_DURATION) {
          return cache.data;
        }

        // Tunggu jika sedang loading
        if (cache?.isLoading) {
          while (cache.isLoading) {
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
          return cache.data || {};
        }

        // Inisialisasi cache untuk user ini jika belum ada
        if (!userActivityCache.current[userAddress]) {
          userActivityCache.current[userAddress] = {
            data: null,
            timestamp: 0,
            isLoading: false,
          };
        }

        userActivityCache.current[userAddress].isLoading = true;

        // Ambil semua jobs dari blockchain
        const allJobs = await getAllJobs(forceRefresh);

        // Filter jobs berdasarkan role user (sebagai client atau freelancer)
        const jobsAsClient = allJobs.filter(
          (job: any) => job.client === userAddress
        );
        const jobsAsFreelancer = allJobs.filter(
          (job: any) => job.freelancer === userAddress
        );

        // Query event MilestoneApproved untuk menghitung earnings
        const milestoneEvents = await suiClient.queryEvents({
          query: {
            MoveEventType: `${CONTRACT_CONFIG.PACKAGE_ID}::${CONTRACT_CONFIG.MODULE_NAME}::MilestoneApproved`,
          },
          order: "descending",
          limit: 100,
        });

        // Filter milestone events yang relevan dengan user
        const userMilestones = milestoneEvents.data.filter((event) => {
          const eventData = event.parsedJson as any;
          return (
            eventData.client === userAddress ||
            eventData.freelancer === userAddress
          );
        });

        // Hitung total earnings dari milestone yang sudah di-approve
        const result = {
          jobsAsClient,
          jobsAsFreelancer,
          milestones: userMilestones,
          totalJobsPosted: jobsAsClient.length,
          totalJobsWorked: jobsAsFreelancer.length,
          totalEarnings: userMilestones.reduce((sum, event) => {
            const eventData = event.parsedJson as any;
            if (eventData.freelancer === userAddress) {
              return sum + (Number(eventData.payment_amount) || 0);
            }
            return sum;
          }, 0),
          isArbiter: userAddress === ARBITER_ADDRESS,
        };

        // Simpan ke cache
        userActivityCache.current[userAddress].data = result;
        userActivityCache.current[userAddress].timestamp = now;
        userActivityCache.current[userAddress].isLoading = false;

        return result;
      } catch (error) {
        if (userActivityCache.current[userAddress]) {
          userActivityCache.current[userAddress].isLoading = false;
        }
        throw error;
      }
    },
    [suiClient, getAllJobs]
  );

  return {
    postJob,
    cancelJob,

    startWork,
    submitWork,
    raiseDispute,

    approveMilestone,
    rejectMilestone,

    arbiterDecide,

    getJobDetails,
    getAllJobs,
    getUserActivity,

    clearCache,

    isLoading,
  };
};
